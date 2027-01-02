// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20 {
    function transfer(address to, uint256 v) external returns (bool);
    function transferFrom(address from, address to, uint256 v) external returns (bool);
}

/// @title CrepusaBook: a book of bonded, fillable GPU-hour quotes and the index printed from it.
/// @notice One market per deployment (e.g. "H100 80GB SXM, 1 GPU-hour"). Amounts are in the stable token's
///         units (USDG: 6 decimals). Prices are stable-token units per GPU-hour.
///
///  Life of a quote:
///   post   provider locks a bond of BOND_X x (price x hours) and lists the hours.
///   fill   anyone takes some hours at the posted price and pays into escrow; they hand over an SSH public key.
///   deliver provider publishes the endpoint within CRED_WINDOW; service time starts.
///   beat   provider proves the node is up at least every BEAT_WINDOW; payment streams up to the last beat.
///   finish after the hours run out, the provider takes the full payment and the fill's bond back.
///   slash  a missed delivery or beat: the renter gets the unearned payment back plus the fill's whole bond,
///          the provider's other quotes are pulled and the provider is blacklisted for BLACKLIST.
///   cancel takes CANCEL_DELAY to become effective, so a quote cannot vanish right before a print. (A provider can
///          still empty its own quote by filling it from another wallet, but is then slashed and blacklisted.)
///          Once it has, anyone may sweep() the quote out of the book (the bond goes back to the provider).
///   dispute the renter may ask the arbiter to rule; a dispute still open RULING_WINDOW after the end
///          lapses in the provider's favour.
///
///  Index: every PRINT_EVERY anyone may call print(). It takes the cheapest DEPTH fillable hours in the book and
///  records their depth-weighted average price. A print with fewer than DEPTH hours is flagged thin.
///  A quote only counts once it has been fillable for MIN_AGE, so it cannot be posted, printed and pulled
///  before anyone had the chance to take it.
contract CrepusaBook {
    // ---- rules ----
    uint256 public constant BOND_X = 2;
    uint256 public constant CRED_WINDOW = 10 minutes;
    uint256 public constant BEAT_WINDOW = 5 minutes;
    uint256 public constant CANCEL_DELAY = 15 minutes;
    uint256 public constant BLACKLIST = 7 days;
    uint256 public constant DISPUTE_WINDOW = 30 minutes;
    uint256 public constant PRINT_EVERY = 15 minutes;
    uint256 public constant DEPTH = 500; // GPU-hours in the index window
    uint256 public constant MAX_ACTIVE = 128; // open quotes the book holds at once (keeps print() bounded)
    uint256 public constant MAX_HOURS = 10_000; // per quote
    uint256 public constant MIN_AGE = 15 minutes; // a quote enters the index only after being fillable this long
    uint256 public constant MIN_PRICE = 10_000; // $0.01 per GPU-hour
    uint256 public constant MIN_VALUE = 1_000_000; // price x hours of a new quote: at least $1
    uint256 public constant RULING_WINDOW = 3 days; // after the end, an unresolved dispute lapses

    IERC20 public immutable stable;
    string public market;
    address public arbiter;

    struct Quote {
        address provider;
        uint64 price; // stable units per GPU-hour
        uint32 hoursOpen; // still fillable
        uint32 hoursTotal;
        uint64 cancelAt; // 0 = live; otherwise the time it stops being fillable
        bool closed; // bond returned, out of the book
    }

    enum FillState { Waiting, Running, Disputed, Done, Slashed }

    struct Fill {
        uint256 quoteId;
        address renter;
        address provider;
        uint32 hoursBought;
        uint64 price;
        uint64 filledAt;
        uint64 startAt; // set by deliver
        uint64 lastBeat;
        uint256 paid; // escrow streamed to the provider so far
        FillState state;
    }

    struct Print {
        uint64 printedAt;
        uint64 index; // depth-weighted price of the cheapest hours (0 if the book is empty)
        uint32 depth; // hours that went into it (max DEPTH)
        uint32 open; // all fillable hours in the book at print time
        bool thin; // depth < DEPTH
    }

    Quote[] public quotes;
    Fill[] public fills;
    Print[] public prints;
    uint64 public lastFullIndex; // index of the newest print that was not thin
    uint256[] internal active; // quote ids still in the book
    mapping(uint256 => uint256) internal activePos; // id => index+1
    mapping(address => uint64) public blacklistedUntil;
    mapping(uint256 => uint64) public postedAt; // quote id => time posted (kept out of the struct so its ABI stays the same)
    mapping(address => uint256) public owed; // transfers that failed (e.g. a frozen address); collect() later

    mapping(uint256 => bool) public disputedOnce; // one dispute per fill

    bool private locked;

    event Posted(uint256 indexed quoteId, address indexed provider, uint256 price, uint256 hrs, uint256 bond);
    event CancelRequested(uint256 indexed quoteId, uint256 effectiveAt);
    event Withdrawn(uint256 indexed quoteId, uint256 bondReturned);
    event Filled(uint256 indexed fillId, uint256 indexed quoteId, address indexed renter, uint256 hrs, uint256 cost, string sshKey);
    event Delivered(uint256 indexed fillId, string endpoint);
    event Beat(uint256 indexed fillId, uint256 at);
    event Claimed(uint256 indexed fillId, uint256 amount);
    event Finished(uint256 indexed fillId, uint256 paid, uint256 bondReturned);
    event Slashed(uint256 indexed fillId, address indexed provider, uint256 refund, uint256 bond, string reason);
    event Disputed(uint256 indexed fillId, string reason);
    event Resolved(uint256 indexed fillId, bool providerAtFault);
    event Blacklisted(address indexed provider, uint256 until);
    event Printed(uint256 indexed printId, uint256 index, uint256 depth, uint256 open, bool thin);
    event ArbiterChanged(address arbiter);
    event Owed(address indexed to, uint256 amount);

    error Bad();
    error NotAllowed();
    error TooEarly();
    error TooLate();
    error BookFull();

    modifier nonReentrant() {
        if (locked) revert NotAllowed();
        locked = true;
        _;
        locked = false;
    }

    constructor(IERC20 stable_, string memory market_, address arbiter_) {
        stable = stable_;
        market = market_;
        arbiter = arbiter_;
    }

    // ------------------------------------------------------------------ provider

    function post(uint256 price, uint256 hrs) external nonReentrant returns (uint256 id) {
        if (price < MIN_PRICE || price > type(uint64).max || hrs == 0 || hrs > MAX_HOURS) revert Bad();
        if (price * hrs < MIN_VALUE) revert Bad();
        if (blacklistedUntil[msg.sender] > block.timestamp) revert NotAllowed();
        if (active.length >= MAX_ACTIVE) _makeRoom(price * hrs);
        uint256 bond = BOND_X * price * hrs;
        _pull(msg.sender, bond);
        id = quotes.length;
        quotes.push(Quote(msg.sender, uint64(price), uint32(hrs), uint32(hrs), 0, false));
        postedAt[id] = uint64(block.timestamp);
        active.push(id);
        activePos[id] = active.length;
        emit Posted(id, msg.sender, price, hrs, bond);
    }

    /// Starts the cancel delay. The quote stays fillable (and in the index) until it runs out.
    function cancel(uint256 id) external {
        Quote storage q = quotes[id];
        if (q.provider != msg.sender) revert NotAllowed();
        if (q.closed || q.cancelAt != 0) revert Bad();
        q.cancelAt = uint64(block.timestamp + CANCEL_DELAY);
        emit CancelRequested(id, q.cancelAt);
    }

    /// Returns the bond on the unfilled hours once the cancel delay has passed (or the quote sold out).
    function withdraw(uint256 id) external nonReentrant {
        Quote storage q = quotes[id];
        if (q.provider != msg.sender) revert NotAllowed();
        if (q.closed) revert Bad();
        if (q.hoursOpen > 0 && (q.cancelAt == 0 || block.timestamp < q.cancelAt)) revert TooEarly();
        _close(id);
    }

    /// Anyone may take a quote whose cancel has run out off the book; the bond on its open hours goes back
    /// to the provider. Keeps dead quotes from holding the MAX_ACTIVE slots.
    function sweep(uint256 id) external nonReentrant {
        Quote storage q = quotes[id];
        if (q.closed || q.cancelAt == 0 || block.timestamp < q.cancelAt) revert TooEarly();
        _close(id);
    }

    /// Takes what a failed transfer left owed to the caller.
    function collect() external nonReentrant {
        uint256 v = owed[msg.sender];
        if (v == 0) revert Bad();
        owed[msg.sender] = 0;
        if (!stable.transfer(msg.sender, v)) revert Bad();
    }

    function deliver(uint256 fillId, string calldata endpoint) external {
        Fill storage f = fills[fillId];
        if (f.provider != msg.sender) revert NotAllowed();
        if (f.state != FillState.Waiting) revert Bad();
        if (block.timestamp > f.filledAt + CRED_WINDOW) revert TooLate();
        if (bytes(endpoint).length == 0 || bytes(endpoint).length > 200) revert Bad();
        f.state = FillState.Running;
        f.startAt = uint64(block.timestamp);
        f.lastBeat = uint64(block.timestamp);
        emit Delivered(fillId, endpoint);
    }

    /// Proof the node is up. Must come within BEAT_WINDOW of the previous one.
    function beat(uint256 fillId) public {
        Fill storage f = fills[fillId];
        if (f.provider != msg.sender) revert NotAllowed();
        if (f.state != FillState.Running && f.state != FillState.Disputed) revert Bad();
        uint256 end = _end(f);
        if (block.timestamp > f.lastBeat + BEAT_WINDOW) revert TooLate();
        uint256 t = block.timestamp < end ? block.timestamp : end;
        if (t <= f.lastBeat) revert Bad();
        f.lastBeat = uint64(t);
        emit Beat(fillId, t);
    }

    function beatMany(uint256[] calldata ids) external {
        for (uint256 i; i < ids.length; i++) beat(ids[i]);
    }

    /// Takes what the stream has paid so far (service time up to the last beat).
    function claim(uint256 fillId) external nonReentrant {
        Fill storage f = fills[fillId];
        if (f.provider != msg.sender) revert NotAllowed();
        if (f.state != FillState.Running) revert Bad();
        uint256 due = earned(fillId) - f.paid;
        if (due == 0) revert Bad();
        f.paid += due;
        _push(msg.sender, due);
        emit Claimed(fillId, due);
    }

    /// After the hours run out with no missed beat: full payment and the fill's bond go to the provider.
    ///      A dispute the arbiter has not ruled on by RULING_WINDOW after the end lapses here.
    function finish(uint256 fillId) external nonReentrant {
        Fill storage f = fills[fillId];
        uint256 end = _end(f);
        if (f.state == FillState.Disputed) {
            if (block.timestamp < end + RULING_WINDOW) revert TooEarly();
        } else if (f.state != FillState.Running) revert Bad();
        if (block.timestamp < end) revert TooEarly();
        if (end > f.lastBeat + BEAT_WINDOW) revert NotAllowed(); // a gap before the end: slashable instead
        uint256 cost = uint256(f.price) * f.hoursBought;
        uint256 due = cost - f.paid;
        uint256 bond = BOND_X * cost;
        f.paid = cost;
        f.state = FillState.Done;
        _push(f.provider, due + bond);
        emit Finished(fillId, cost, bond);
    }

    // ------------------------------------------------------------------ renter

    function fill(uint256 quoteId, uint256 hrs, string calldata sshKey) external nonReentrant returns (uint256 fillId) {
        Quote storage q = quotes[quoteId];
        if (!_fillable(q)) revert NotAllowed();
        if (hrs == 0 || hrs > q.hoursOpen) revert Bad();
        if (msg.sender == q.provider) revert NotAllowed();
        if (bytes(sshKey).length < 32 || bytes(sshKey).length > 800) revert Bad();
        uint256 cost = uint256(q.price) * hrs;
        _pull(msg.sender, cost);
        q.hoursOpen -= uint32(hrs);
        fillId = fills.length;
        fills.push(Fill(quoteId, msg.sender, q.provider, uint32(hrs), q.price, uint64(block.timestamp), 0, 0, 0, FillState.Waiting));
        if (q.hoursOpen == 0) _remove(quoteId);
        emit Filled(fillId, quoteId, msg.sender, hrs, cost, sshKey);
    }

    /// Anyone can slash a missed delivery or a missed beat. Proceeds always go to the renter.
    function slash(uint256 fillId) external nonReentrant {
        Fill storage f = fills[fillId];
        string memory reason;
        if (f.state == FillState.Waiting) {
            if (block.timestamp <= f.filledAt + CRED_WINDOW) revert TooEarly();
            reason = "no delivery";
        } else if (f.state == FillState.Running || f.state == FillState.Disputed) {
            uint256 end = _end(f);
            uint256 lim = f.lastBeat + BEAT_WINDOW;
            if (block.timestamp <= lim || lim >= end) revert TooEarly();
            reason = "missed beat";
        } else revert Bad();
        _slash(fillId, reason);
    }

    /// Renter says the endpoint does not work. Opens a ruling by the arbiter; the provider keeps beating meanwhile.
    function dispute(uint256 fillId, string calldata reason) external {
        Fill storage f = fills[fillId];
        if (f.renter != msg.sender) revert NotAllowed();
        if (f.state != FillState.Running) revert Bad();
        if (disputedOnce[fillId]) revert NotAllowed(); // already ruled on
        if (block.timestamp > f.startAt + DISPUTE_WINDOW) revert TooLate();
        disputedOnce[fillId] = true;
        f.state = FillState.Disputed;
        emit Disputed(fillId, reason);
    }

    // ------------------------------------------------------------------ arbiter

    function resolve(uint256 fillId, bool providerAtFault) external nonReentrant {
        if (msg.sender != arbiter) revert NotAllowed();
        Fill storage f = fills[fillId];
        if (f.state != FillState.Disputed) revert Bad();
        emit Resolved(fillId, providerAtFault);
        if (providerAtFault) {
            f.lastBeat = f.startAt; // time on a bad endpoint is not service
            _slash(fillId, "bad endpoint");
        } else {
            f.state = FillState.Running;
        }
    }

    function setArbiter(address a) external {
        if (msg.sender != arbiter || a == address(0)) revert NotAllowed();
        arbiter = a;
        emit ArbiterChanged(a);
    }

    // ------------------------------------------------------------------ index

    function print() external returns (uint256 printId) {
        uint256 n = prints.length;
        if (n > 0 && block.timestamp < prints[n - 1].printedAt + PRINT_EVERY) revert TooEarly();
        (uint256 idx, uint256 depth, uint256 open) = preview();
        prints.push(Print(uint64(block.timestamp), uint64(idx), uint32(depth), uint32(open), depth < DEPTH));
        if (depth >= DEPTH) lastFullIndex = uint64(idx);
        printId = n;
        emit Printed(n, idx, depth, open, depth < DEPTH);
    }

    /// The index print() would record right now.
    function preview() public view returns (uint256 index, uint256 depth, uint256 open) {
        return _index(false);
    }

    /// The index the book is already heading for: quotes too young to be printed count, quotes being cancelled do not.
    function upcoming() external view returns (uint256 index, uint256 depth, uint256 open) {
        return _index(true);
    }

    function _index(bool soon) internal view returns (uint256 index, uint256 depth, uint256 open) {
        uint256 m = active.length;
        uint256[] memory p = new uint256[](m);
        uint256[] memory h = new uint256[](m);
        uint256 k;
        for (uint256 i; i < m; i++) {
            Quote storage q = quotes[active[i]];
            if (!_fillable(q)) continue;
            if (soon ? q.cancelAt != 0 : block.timestamp < uint256(postedAt[active[i]]) + MIN_AGE) continue;
            p[k] = q.price;
            h[k] = q.hoursOpen;
            open += q.hoursOpen;
            k++;
        }
        uint256 sum;
        while (depth < DEPTH) {
            uint256 best = type(uint256).max;
            uint256 bi;
            for (uint256 i; i < k; i++) if (h[i] > 0 && p[i] < best) { best = p[i]; bi = i; }
            if (best == type(uint256).max) break;
            uint256 take = h[bi];
            if (depth + take > DEPTH) take = DEPTH - depth;
            sum += best * take;
            depth += take;
            h[bi] = 0;
        }
        index = depth == 0 ? 0 : sum / depth;
    }

    // ------------------------------------------------------------------ views

    function earned(uint256 fillId) public view returns (uint256) {
        Fill storage f = fills[fillId];
        if (f.startAt == 0) return 0;
        uint256 served = f.lastBeat - f.startAt;
        uint256 total = uint256(f.hoursBought) * 1 hours;
        if (served > total) served = total;
        return (uint256(f.price) * f.hoursBought * served) / total;
    }

    function endOf(uint256 fillId) external view returns (uint256) {
        return _end(fills[fillId]);
    }

    function activeQuotes() external view returns (uint256[] memory) {
        return active;
    }

    function counts() external view returns (uint256 nQuotes, uint256 nFills, uint256 nPrints, uint256 nActive) {
        return (quotes.length, fills.length, prints.length, active.length);
    }

    function fillableHours(uint256 id) external view returns (uint256) {
        Quote storage q = quotes[id];
        return _fillable(q) ? q.hoursOpen : 0;
    }

    // ------------------------------------------------------------------ internal

    function _fillable(Quote storage q) internal view returns (bool) {
        return !q.closed && q.hoursOpen > 0 && (q.cancelAt == 0 || block.timestamp < q.cancelAt)
            && blacklistedUntil[q.provider] <= block.timestamp;
    }

    function _end(Fill storage f) internal view returns (uint256) {
        return f.startAt == 0 ? 0 : uint256(f.startAt) + uint256(f.hoursBought) * 1 hours;
    }

    function _slash(uint256 fillId, string memory reason) internal {
        Fill storage f = fills[fillId];
        uint256 cost = uint256(f.price) * f.hoursBought;
        uint256 served = earned(fillId); // proven service is still paid
        if (served < f.paid) served = f.paid;
        uint256 toProvider = served - f.paid;
        uint256 refund = cost - served;
        uint256 bond = BOND_X * cost;
        f.paid = served;
        f.state = FillState.Slashed;
        address p = f.provider;
        uint64 until = uint64(block.timestamp + BLACKLIST);
        blacklistedUntil[p] = until;
        if (toProvider > 0) _push(p, toProvider);
        _push(f.renter, refund + bond);
        emit Slashed(fillId, p, refund, bond, reason);
        emit Blacklisted(p, until);
        // pull the provider's other quotes: bond on unfilled hours goes back, they leave the book
        for (uint256 i = active.length; i > 0; i--) {
            uint256 id = active[i - 1];
            if (quotes[id].provider == p) _close(id);
        }
    }

    function _close(uint256 id) internal {
        Quote storage q = quotes[id];
        uint256 back = BOND_X * uint256(q.price) * q.hoursOpen;
        q.hoursOpen = 0;
        q.closed = true;
        if (activePos[id] != 0) _remove(id);
        if (back > 0) _push(q.provider, back);
        emit Withdrawn(id, back);
    }

    function _remove(uint256 id) internal {
        uint256 pos = activePos[id];
        if (pos == 0) return;
        uint256 last = active[active.length - 1];
        active[pos - 1] = last;
        activePos[last] = pos;
        active.pop();
        activePos[id] = 0;
    }

    function _pull(address from, uint256 v) internal {
        if (!stable.transferFrom(from, address(this), v)) revert Bad();
    }

    /// A transfer that fails (for example to an address the stable token has frozen) is recorded in owed
    /// instead of reverting, so it cannot block a slash or a finish that also pays someone else.
    function _push(address to, uint256 v) internal {
        try stable.transfer(to, v) returns (bool ok) {
            if (ok) return;
        } catch {}
        owed[to] += v;
        emit Owed(to, v);
    }

    /// The book is full: drop quotes whose cancel has run out; if none, the live quote worth
    /// the least (price x open hours) makes way for a bigger one. Otherwise the new quote is refused. Size decides, not
    /// price, so a swarm of tiny quotes cannot push the real ones out.
    function _makeRoom(uint256 value) internal {
        uint256 smallest;
        uint256 least = type(uint256).max;
        for (uint256 i = active.length; i > 0; i--) {
            uint256 id = active[i - 1];
            Quote storage q = quotes[id];
            if (!_fillable(q)) { _close(id); continue; } // cancelled and run out, or provider blacklisted
            uint256 v = uint256(q.price) * q.hoursOpen;
            if (v < least) { least = v; smallest = id; }
        }
        if (active.length < MAX_ACTIVE) return;
        if (value <= least) revert BookFull();
        _close(smallest);
    }
}
