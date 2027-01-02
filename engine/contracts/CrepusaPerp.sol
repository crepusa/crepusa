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
    function upcoming() external view returns (uint256 index, uint256 depth, uint256 open);
    function lastFullIndex() external view returns (uint64);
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
///             Closing works the same way (from full prints and a full book only, at most EXIT_GAP_BPS from the
///             mark), and so do vault deposits and withdrawals: nobody leaves on a move everyone can see either.
///             Liquidations use the mark alone, so a single odd quote cannot liquidate anyone.
///   funding   accrues every second: rate = skew / maxSide() x MAX_FUNDING_BPS per hour of notional.
///             The heavy side pays; the vault is the counterparty.
///   caps      MAX_LEVERAGE, open interest per side at most half of the vault, an absolute cap in money, and
///             maxSide() hours: MAX_SKEW_BPS of skewScale. The last one keeps the whole price effect of skew
///             (in and out again) under MAX_SKEW_BPS, far inside the smallest margin. Without it a position
///             could lose more than its margin to skew alone, and its twin on the other side would be paid
///             that difference by the vault.
/// Sizes use 6 decimals (1_000_000 = one GPU-hour). Prices are stable units per GPU-hour.
contract CrepusaPerp {
    uint256 public constant TWAP_PRINTS = 4; // 4 x 15 min = 1 hour
    uint256 public constant STALE = 30 minutes;
    uint256 public constant TWAP_SPAN = 2 hours; // oldest of the TWAP prints may be at most this far before the newest
    uint256 public constant MAX_MOVE_BPS = 200; // 2 % per print interval (about 8 % an hour): GPU rent does not move faster
    uint256 public constant MAX_STEPS = 4; // print intervals of movement allowed at once after a quiet spell
    uint256 public constant PRINT_EVERY = 15 minutes; // must match the book
    uint256 public constant EXIT_GAP_BPS = 2000; // how far from the mark the visible book may push an exit price
    uint256 public constant MAX_SKEW_BPS = 500; // size per side: at most 5 % of skewScale
    uint256 public constant MIN_MARGIN = 1_000_000; // $1: no dust positions for the keepers to watch
    uint256 public constant LP_LOCK = 1 days; // after a deposit: no jumping in for one trader's loss
    uint256 public constant INITIAL_BPS = 1000; // equity right after opening: at least 10 % of notional
    uint256 public constant MAX_LEVERAGE = 5;
    uint256 public constant MAINT_BPS = 500; // 5 % of notional
    uint256 public constant FEE_BPS = 10;
    uint256 public constant MAX_FUNDING_BPS = 10; // per hour at full skew
    uint256 public constant LIQ_REWARD_BPS = 2000; // share of what is left that goes to the liquidator
    uint256 public constant DEAD_SHARES = 1e6; // $1 of the first deposit stays for good: a share cannot be made absurdly dear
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
    int256 public longFunding; // sum size*fundingAt
    int256 public shortFunding;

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
    event Donated(address indexed from, uint256 amount);
    event Opened(address indexed trader, bool isLong, uint256 size, uint256 price, uint256 margin, uint256 fee);
    event Closed(address indexed trader, uint256 price, int256 pnl, int256 funding, uint256 payout);
    event Liquidated(address indexed trader, address indexed by, uint256 price, uint256 reward);

    error Bad();
    error Frozen();
    error Cap();
    error Healthy();
    error Locked();
    error Slippage();

    modifier nonReentrant() {
        if (locked) revert Bad();
        locked = true;
        _;
        locked = false;
    }

    constructor(IStable stable_, ICrepusaBook book_, uint256 skewScale_, uint256 sideCap_) {
        stable = stable_;
        book = book_;
        if (skewScale_ * MAX_SKEW_BPS / 10_000 == 0) revert Bad();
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

    /// The most size (6 decimals) one side may hold.
    function maxSide() public view returns (uint256) {
        return skewScale * MAX_SKEW_BPS / 10_000;
    }

    // ------------------------------------------------------------------ funding

    function fundingRate() public view returns (int256 bpsPerHour1e6) {
        int256 skew = int256(longSize) - int256(shortSize);
        int256 s = (skew * 1e6) / int256(maxSide());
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
        return _vaultValue(m, m);
    }

    /// Vault equity with the longs valued at one price and the shorts at another.
    function _vaultValue(uint256 longAt, uint256 shortAt) internal view returns (uint256) {
        int256 longPnl = int256(longSize * longAt / ONE) - int256(longCost);
        int256 shortPnl = int256(shortCost) - int256(shortSize * shortAt / ONE);
        uint256 owedOut = (longPnl > 0 ? uint256(longPnl) : 0) + (shortPnl > 0 ? uint256(shortPnl) : 0);
        return owedOut >= lpCash ? 0 : lpCash - owedOut;
    }

    /// What closing every position would pay back on top: the average skew premium (at `price`) still in the book.
    function _skewRefund(uint256 price) internal view returns (uint256) {
        uint256 net = longSize > shortSize ? longSize - shortSize : shortSize - longSize;
        return price * net / ONE * net / (2 * skewScale);
    }

    /// Funding each side as a whole has run up so far (positive: the side owes the vault).
    function _fundingDue(uint256 m) internal view returns (int256 longs, int256 shorts) {
        int256 f = _pendingFundingIndex(m);
        longs = (f * int256(longSize) - longFunding) / int256(ONE) / 1e6;
        shorts = (shortFunding - f * int256(shortSize)) / int256(ONE) / 1e6;
    }

    /// What the vault is worth to a newcomer: everything open counts, losses and funding included, so what has
    /// already been earned stays with the LPs who carried the risk. The skew refund is not taken off, because a
    /// liquidated position never collects it: with one side full this makes shares a little dearer.
    function _depositValue(uint256 m, uint256 lo, uint256 hi) internal view returns (uint256) {
        (int256 fl, int256 fs) = _fundingDue(m);
        int256 v = int256(lpCash) + fl + fs;
        v -= int256(longSize * lo / ONE) - int256(longCost);
        v -= int256(shortCost) - int256(shortSize * hi / ONE);
        return v > 0 ? uint256(v) : 0;
    }

    /// What may leave: cash minus everything traders are owed, with nothing counted that is not collected yet.
    function _withdrawValue(uint256 m, uint256 lo, uint256 hi) internal view returns (uint256) {
        (int256 fl, int256 fs) = _fundingDue(m);
        uint256 owedOut = _skewRefund(hi) + (fl < 0 ? uint256(-fl) : 0) + (fs < 0 ? uint256(-fs) : 0);
        uint256 v = _vaultValue(hi, lo);
        return owedOut >= v ? 0 : v - owedOut;
    }

    /// The shares a deposit of `amount` gets now. 0: refused (the vault is wiped out, new money would only pay old
    /// claims; or a first deposit of $1 or less).
    function depositQuote(uint256 amount) public view returns (uint256) {
        if (totalShares == 0) return amount > DEAD_SHARES ? amount - DEAD_SHARES : 0;
        (uint256 m, ) = mark();
        (uint256 lo, uint256 hi) = _visible(m);
        uint256 v = _depositValue(m, lo, hi);
        return v == 0 ? 0 : (amount * totalShares) / v;
    }

    /// What `s` shares pay out now.
    function withdrawQuote(uint256 s) public view returns (uint256) {
        if (totalShares == 0) return 0;
        (uint256 m, ) = mark();
        (uint256 lo, uint256 hi) = _visible(m);
        return (s * _withdrawValue(m, lo, hi)) / totalShares;
    }

    function deposit(uint256 amount, uint256 minShares) external nonReentrant {
        uint256 s = depositQuote(amount);
        if (s == 0) revert Bad();
        if (s < minShares) revert Slippage();
        if (totalShares == 0) totalShares = DEAD_SHARES; // nobody's
        lockedUntil[msg.sender] = uint64(block.timestamp + LP_LOCK);
        _pull(msg.sender, amount);
        lpCash += amount;
        totalShares += s;
        shares[msg.sender] += s;
        emit Deposited(msg.sender, amount, s);
    }

    /// Money for the vault without shares. Also the way back if it was ever wiped out to zero.
    function donate(uint256 amount) external nonReentrant {
        _pull(msg.sender, amount);
        lpCash += amount;
        emit Donated(msg.sender, amount);
    }

    /// Withdraws a share of the vault, as long as the net exposure (long minus short) stays within half of
    /// what is left, and the larger side within four times it: hedged positions offset each other, but the winners
    /// among them are paid first and need cash in the vault.
    function withdraw(uint256 s, uint256 minOut) external nonReentrant {
        if (s == 0 || s > shares[msg.sender]) revert Bad();
        if (block.timestamp < lockedUntil[msg.sender]) revert Locked();
        (uint256 m, ) = mark();
        (uint256 lo, uint256 hi) = _visible(m);
        uint256 amount = withdrawQuote(s);
        if (amount < minOut) revert Slippage();
        shares[msg.sender] -= s;
        totalShares -= s;
        lpCash -= amount;
        uint256 left = _withdrawValue(m, lo, hi);
        uint256 net = longSize > shortSize ? longSize - shortSize : shortSize - longSize;
        if (net * hi / ONE > left / 2 || (longSize > shortSize ? longSize : shortSize) * hi / ONE > left * 4) revert Cap();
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

    /// The worst of mark, latest print, live book and upcoming book for the side being opened, and whether the live book is deep enough.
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
        (next, , ) = book.upcoming(); // a new or leaving quote everyone can read already
        if (next > 0 && (isLong ? next > ref : next < ref)) ref = next;
    }

    /// The lowest and highest of the mark, the last full print, the live book and the upcoming book. Only full ones
    /// count, and none may be further than EXIT_GAP_BPS from the mark. The last full print has no age limit, so
    /// making the book thin does not bring an older price back.
    function _visible(uint256 m) internal view returns (uint256 lo, uint256 hi) {
        lo = hi = m;
        uint256 full = book.DEPTH();
        uint256 next = book.lastFullIndex();
        if (next > 0) { if (next < lo) lo = next; if (next > hi) hi = next; }
        uint256 depth;
        (next, depth, ) = book.preview();
        if (depth >= full) { if (next < lo) lo = next; if (next > hi) hi = next; }
        (next, depth, ) = book.upcoming();
        if (depth >= full) { if (next < lo) lo = next; if (next > hi) hi = next; }
        uint256 gap = m * EXIT_GAP_BPS / 10_000;
        if (lo < m - gap) lo = m - gap;
        if (hi > m + gap) hi = m + gap;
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
        if (positions[msg.sender].size != 0 || size == 0 || margin < MIN_MARGIN) revert Bad();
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
        if (sideAfter > maxSide() || sideAfter * m / ONE > limit) revert Cap();
        _pull(msg.sender, margin + fee);
        lpCash += fee;
        positions[msg.sender] = Position(isLong, size, price, margin, fundingIndex);
        int256 at = int256(size) * fundingIndex;
        if (isLong) { longSize += size; longCost += notional; longFunding += at; } else { shortSize += size; shortCost += notional; shortFunding += at; }
        // entered above (below) the mark: there must still be real margin left at the mark
        (int256 equity, , , ) = equityOf(msg.sender);
        if (equity < int256(notional * INITIAL_BPS / 10_000)) revert Cap();
        emit Opened(msg.sender, isLong, size, price, margin, fee);
    }

    /// Profit or loss and funding of a position at the plain current mark. Liquidations use this: skew is left
    /// out, so nobody can push a healthy trader under maintenance by opening the other side.
    function equityOf(address t) public view returns (int256 equity, int256 pnl, int256 funding, uint256 exitPrice) {
        (uint256 m, ) = mark();
        return _equity(positions[t], m, m);
    }

    /// The same at the price close() would give now: the mark, or what the book already shows if that is worse, moved by the skew.
    function closeQuote(address t) public view returns (int256 equity, int256 pnl, int256 funding, uint256 exitPrice) {
        (uint256 m, ) = mark();
        (uint256 lo, uint256 hi) = _visible(m);
        Position memory p = positions[t];
        return _equity(p, m, _price(p.isLong ? lo : hi, !p.isLong, p.size));
    }

    function _equity(Position memory p, uint256 m, uint256 exitAt) internal view returns (int256 equity, int256 pnl, int256 funding, uint256 exitPrice) {
        if (p.size == 0) return (0, 0, 0, 0);
        exitPrice = exitAt;
        int256 diff = int256(exitPrice) - int256(p.entry);
        pnl = (p.isLong ? diff : -diff) * int256(p.size) / int256(ONE);
        int256 fIdx = _pendingFundingIndex(m);
        int256 paidPerUnit = fIdx - p.fundingAt;
        funding = (p.isLong ? paidPerUnit : -paidPerUnit) * int256(p.size) / int256(ONE) / 1e6;
        equity = int256(p.margin) + pnl - funding;
    }

    /// `minOut` guards the payout: a profit is capped by the cash in the vault until the losing side has paid in.
    function close(uint256 limitPrice, uint256 minOut) external nonReentrant {
        Position memory p = positions[msg.sender];
        if (p.size == 0) revert Bad();
        (uint256 m, ) = _mark();
        _accrue(m);
        (int256 equity, int256 pnl, int256 funding, uint256 price) = closeQuote(msg.sender);
        if (p.isLong ? price < limitPrice : price > limitPrice) revert Bad();
        uint256 fee = (p.size * price / ONE) * FEE_BPS / 10_000;
        _remove(msg.sender, p);
        int256 payout = equity - int256(fee);
        uint256 out = payout > 0 ? uint256(payout) : 0;
        if (out > lpCash + p.margin) out = lpCash + p.margin; // profit is capped by what the vault holds
        if (out < minOut) revert Slippage();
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
        int256 at = int256(p.size) * p.fundingAt;
        if (p.isLong) { longSize -= p.size; longCost -= cost; longFunding -= at; } else { shortSize -= p.size; shortCost -= cost; shortFunding -= at; }
        delete positions[t];
    }

    function _pull(address from, uint256 v) internal {
        if (!stable.transferFrom(from, address(this), v)) revert Bad();
    }

    function _push(address to, uint256 v) internal {
        if (!stable.transfer(to, v)) revert Bad();
    }
}
