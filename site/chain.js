// Shared chain access for the landing page and the app. Reads go through /rpc (proxied to Robinhood Chain by nginx);
// writes go through the visitor's own wallet. Contract addresses come from /deployment.json, written by the deploy.
(function () {
  const E = window.ethers;
  const BOOK = [
    "function market() view returns (string)",
    "function arbiter() view returns (address)",
    "function quotes(uint256) view returns (address provider, uint64 price, uint32 hoursOpen, uint32 hoursTotal, uint64 cancelAt, bool closed)",
    "function fills(uint256) view returns (uint256 quoteId, address renter, address provider, uint32 hoursBought, uint64 price, uint64 filledAt, uint64 startAt, uint64 lastBeat, uint256 paid, uint8 state)",
    "function prints(uint256) view returns (uint64 printedAt, uint64 index, uint32 depth, uint32 open, bool thin)",
    "function counts() view returns (uint256 nQuotes, uint256 nFills, uint256 nPrints, uint256 nActive)",
    "function activeQuotes() view returns (uint256[])",
    "function preview() view returns (uint256 index, uint256 depth, uint256 open)",
    "function earned(uint256) view returns (uint256)",
    "function endOf(uint256) view returns (uint256)",
    "function blacklistedUntil(address) view returns (uint64)",
    "function post(uint256 price, uint256 hrs) returns (uint256)",
    "function cancel(uint256 id)",
    "function withdraw(uint256 id)",
    "function collect()",
    "function owed(address) view returns (uint256)",
    "function fill(uint256 quoteId, uint256 hrs, string sshKey) returns (uint256)",
    "function deliver(uint256 fillId, string endpoint)",
    "function beat(uint256 fillId)",
    "function claim(uint256 fillId)",
    "function finish(uint256 fillId)",
    "function slash(uint256 fillId)",
    "function dispute(uint256 fillId, string reason)",
    "function print() returns (uint256)",
    "event Posted(uint256 indexed quoteId, address indexed provider, uint256 price, uint256 hrs, uint256 bond)",
    "event Filled(uint256 indexed fillId, uint256 indexed quoteId, address indexed renter, uint256 hrs, uint256 cost, string sshKey)",
    "event Delivered(uint256 indexed fillId, string endpoint)",
    "event Printed(uint256 indexed printId, uint256 index, uint256 depth, uint256 open, bool thin)",
    "error Bad()", "error NotAllowed()", "error TooEarly()", "error TooLate()", "error BookFull()",
  ];
  const PERP = [
    "function mark() view returns (uint256 price, bool live)",
    "function fundingRate() view returns (int256)",
    "function vaultValue() view returns (uint256)",
    "function lpCash() view returns (uint256)",
    "function totalShares() view returns (uint256)",
    "function shares(address) view returns (uint256)",
    "function longSize() view returns (uint256)",
    "function shortSize() view returns (uint256)",
    "function sideCap() view returns (uint256)",
    "function maxSide() view returns (uint256)",
    "function positions(address) view returns (bool isLong, uint256 size, uint256 entry, uint256 margin, int256 fundingAt)",
    "function quote(bool isLong, uint256 size) view returns (uint256 price, uint256 fee)",
    "function closeQuote(address) view returns (int256 equity, int256 pnl, int256 funding, uint256 exitPrice)",
    "function depositQuote(uint256 amount) view returns (uint256)",
    "function withdrawQuote(uint256 s) view returns (uint256)",
    "function deposit(uint256 amount, uint256 minShares)",
    "function withdraw(uint256 s, uint256 minOut)",
    "function open(bool isLong, uint256 size, uint256 margin, uint256 limitPrice)",
    "function close(uint256 limitPrice, uint256 minOut)",
    "error Bad()", "error Frozen()", "error Cap()", "error Healthy()", "error Locked()", "error Slippage()",
  ];
  const ERC20 = [
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address, address) view returns (uint256)",
    "function approve(address, uint256) returns (bool)",
  ];

  const HF = (window.HF = { ready: null, dep: null, BOOK, PERP, ERC20 });

  HF.ready = (async () => {
    try {
      const r = await fetch("/deployment.json", { cache: "no-store" });
      if (!r.ok) return null;
      let dep = await r.json();
      if (!dep.book) return null;
      if (Number(dep.chainId) === 4663) dep = { chainName: "Robinhood Chain", publicRpc: "https://rpc.mainnet.chain.robinhood.com", explorer: "https://robinhoodchain.blockscout.com", ...dep };
      HF.dep = dep;
      HF.rpc = new E.JsonRpcProvider(location.origin + "/rpc", dep.chainId, { staticNetwork: true, batchMaxCount: 20 });
      HF.book = new E.Contract(dep.book, BOOK, HF.rpc);
      HF.perp = new E.Contract(dep.perp, PERP, HF.rpc);
      HF.stable = new E.Contract(dep.stable, ERC20, HF.rpc);
      return dep;
    } catch { return null; }
  })();

  HF.usd = (v, dp = 2) => (v == null ? "—" : (BigInt(v) < 0n ? "-$" : "$") + Math.abs(Number(E.formatUnits(v, 6))).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp }));
  HF.hrs = (v) => Number(E.formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 2 });
  HF.short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
  // The public RPC answers getLogs for at most 10M blocks at a time (~11 days), so walk back
  // from the head in chunks and stop once `enough(logs so far)` says so or the deploy block is reached.
  HF.logsBack = async (filter, enough) => {
    const SPAN = 9_000_000, start = Number(HF.dep.block || 0), out = [];
    let to = await HF.rpc.getBlockNumber();
    while (to >= start) {
      const from = Math.max(start, to - SPAN + 1);
      out.unshift(...(await HF.book.queryFilter(filter, from, to)));
      if (enough && enough(out)) break;
      to = from - 1;
    }
    return out;
  };
  // gas can rise between the estimate and the block (a 15-minute boundary also records the mark): leave room
  HF.send = async (c, fn, ...args) => c[fn](...args, { gasLimit: ((await c[fn].estimateGas(...args)) * 13n) / 10n + 40000n });
  HF.explorer = (kind, x) => (HF.dep && HF.dep.explorer ? `${HF.dep.explorer}/${kind}/${x}` : null);

  // Latest print and the live preview, for the landing page strip and the app header.
  HF.snapshot = async () => {
    await HF.ready;
    if (!HF.book) return null;
    const [c, pv] = await Promise.all([HF.book.counts(), HF.book.preview()]);
    const n = Number(c.nPrints);
    const last = n ? await HF.book.prints(n - 1) : null;
    return { counts: c, preview: pv, last, nPrints: n };
  };
})();
