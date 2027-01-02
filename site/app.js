(() => {
  const E = window.ethers;
  const HF = window.HF;
  const $ = (id) => document.getElementById(id);
  const STATES = ["Waiting for endpoint", "Running", "Disputed", "Finished", "Slashed"];
  const CRED = 600, BEAT = 300, DISPUTE = 1800, RULING = 3 * 86400, PRINT_EVERY = 900;
  let me = null, signer = null, side = "long", fillQuote = null, lastQuotes = new Map();

  // ---------------------------------------------------------------- helpers
  // Deadlines are judged by block time, not the visitor's clock: keep the offset from the latest block.
  let chainOffset = 0;
  const now = () => Math.floor(Date.now() / 1000) + chainOffset;
  const utc = (t) => new Date(Number(t) * 1000).toISOString().slice(0, 16).replace("T", " ");
  const ago = (t) => { const s = now() - Number(t); return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // what the visitor typed, in 6-decimal units; 0 when it is not a usable number
  const toU = (x) => { const v = Number(x); return v > 0 && v < 1e12 ? E.parseUnits(v.toFixed(6), 6) : 0n; };
  let toastT;
  function toast(msg, kind = "") {
    const t = $("toast");
    t.textContent = msg; t.className = "toast " + kind; t.hidden = false;
    clearTimeout(toastT);
    if (kind !== "wait") toastT = setTimeout(() => (t.hidden = true), 6000);
  }
  const REASONS = {
    Bad: "The contract refused these values. Check the amounts and the state of the fill.",
    NotAllowed: "Not allowed for this wallet right now (your own quote, a blacklisted provider, or a quote that is no longer fillable).",
    TooEarly: "Too early: the deadline or delay has not passed yet.",
    TooLate: "Too late: the window for this action has closed.",
    BookFull: "All 128 quote slots are taken. A quote worth more than the smallest one still gets in: raise the hours.",
    Frozen: "The perp is frozen: it needs four non-thin prints in the last hour and 500 fillable hours in the book before new positions open.",
    Cap: "Over a cap: leverage above 5×, or this side is full (half the vault or the market's size limit). Try a smaller size or more margin.",
    Slippage: "The price moved while you were confirming, so nothing was sent. Try again.",
    Locked: "Vault deposits stay in for 24 hours. Try again after that.",
    Healthy: "That position is above maintenance margin.",
  };
  function reason(e) {
    if (e && (e.code === "ACTION_REJECTED" || e.code === 4001)) return "You rejected the request in your wallet.";
    const data = e?.data || e?.error?.data || e?.info?.error?.data;
    for (const abi of [HF.BOOK, HF.PERP]) {
      try { const p = new E.Interface(abi).parseError(data); if (p && REASONS[p.name]) return REASONS[p.name]; } catch {}
    }
    const m = e?.shortMessage || e?.message || "Transaction failed.";
    if (/insufficient funds/i.test(m)) return "Not enough ETH on Robinhood Chain for gas.";
    if (/transfer amount exceeds balance|balance/i.test(m)) return "Not enough USDG in this wallet.";
    return m.length > 160 ? m.slice(0, 160) + "…" : m;
  }
  async function tx(label, fn) {
    if (!signer) { toast("Connect a wallet first.", "err"); return false; }
    try {
      toast(`${label}: confirm in your wallet…`, "wait");
      const t = await fn();
      toast(`${label}: waiting for the chain…`, "wait");
      await t.wait();
      toast(`${label}: done.`, "ok");
      refresh();
      return true;
    } catch (e) { toast(`${label}: ${reason(e)}`, "err"); return false; }
  }
  async function allow(spender, amount) {
    const s = HF.stable.connect(signer);
    if ((await s.allowance(me, spender)) >= amount) return true;
    return tx("Approve USDG", () => s.approve(spender, amount));
  }

  // ---------------------------------------------------------------- wallet
  async function connect() {
    if (!window.ethereum) { toast("No wallet found. Install a browser wallet such as MetaMask or Rabby.", "err"); return; }
    if (!HF.dep) { toast("The contracts are not deployed yet.", "err"); return; }
    try {
      const bp = new E.BrowserProvider(window.ethereum);
      await bp.send("eth_requestAccounts", []);
      const hex = "0x" + HF.dep.chainId.toString(16);
      const cur = await bp.send("eth_chainId", []);
      if (cur !== hex) {
        try { await bp.send("wallet_switchEthereumChain", [{ chainId: hex }]); }
        catch (e) {
          if (e?.error?.code === 4902 || e?.code === 4902 || /Unrecognized chain/i.test(e?.message || "")) {
            await bp.send("wallet_addEthereumChain", [{ chainId: hex, chainName: HF.dep.chainName || "Robinhood Chain", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: [HF.dep.publicRpc], blockExplorerUrls: HF.dep.explorer ? [HF.dep.explorer] : [] }]);
          } else throw e;
        }
      }
      const fresh = new E.BrowserProvider(window.ethereum);
      signer = await fresh.getSigner();
      me = (await signer.getAddress()).toLowerCase();
      $("connect").textContent = HF.short(me);
      refresh();
    } catch (e) { toast(reason(e), "err"); }
  }
  if (window.ethereum) {
    window.ethereum.on?.("accountsChanged", (a) => { signer = null; me = null; $("connect").textContent = "CONNECT WALLET"; if (a?.length) connect(); else refresh(); });
    window.ethereum.on?.("chainChanged", () => location.reload());
  }

  // ---------------------------------------------------------------- views
  document.querySelectorAll(".app-tabs [data-view]").forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
  function show(v) {
    document.querySelectorAll(".app-tabs [data-view]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === v)));
    document.querySelectorAll(".view").forEach((s) => (s.hidden = s.dataset.view !== v));
    history.replaceState(null, "", "#" + v);
    refresh();
  }

  // ---------------------------------------------------------------- strip
  async function strip() {
    const [s, blk] = await Promise.all([HF.snapshot(), HF.rpc.getBlock("latest")]);
    if (!s) return;
    chainOffset = Number(blk.timestamp) - Math.floor(Date.now() / 1000);
    $("sMarket").textContent = HF.dep.market;
    $("sIndex").textContent = !s.last ? "no prints yet" : s.last.index > 0n ? `${HF.usd(s.last.index)}${s.last.thin ? " · thin" : ""} · #${s.nPrints - 1}` : `#${s.nPrints - 1} · thin, no supply`;
    $("sPreview").textContent = s.preview.depth > 0n ? HF.usd(s.preview.index) : "—";
    $("sDepth").textContent = `${s.preview.depth} / 500 hrs`;
    $("sOpen").textContent = `${s.preview.open} hrs`;
    const due = s.last ? Number(s.last.printedAt) + PRINT_EVERY - now() : 0;
    $("sNext").textContent = due > 0 ? `${Math.floor(due / 60)}:${String(due % 60).padStart(2, "0")}` : "due now";
    return s;
  }

  // ---------------------------------------------------------------- book
  async function book() {
    const ids = await HF.book.activeQuotes();
    const qs = await Promise.all(ids.map(async (id) => ({ id: Number(id), q: await HF.book.quotes(id) })));
    qs.sort((a, b) => Number(a.q.price - b.q.price));
    lastQuotes = new Map(qs.map((x) => [x.id, x.q]));
    const t = now();
    const open = qs.filter(({ q }) => Number(q.cancelAt) === 0 || Number(q.cancelAt) > t); // a cancel that ran out is off the market, even before someone sweeps it
    const rows = open.map(({ id, q }) => {
      const pending = Number(q.cancelAt) > 0;
      const status = pending ? `Leaves in ${Math.max(0, Math.ceil((Number(q.cancelAt) - t) / 60))} min` : "Fillable";
      const mine = me && q.provider.toLowerCase() === me;
      const btn = mine ? `<span class="muted">yours</span>` : `<button class="btn-ghost small" data-fill="${id}">FILL</button>`;
      return `<tr><td>${id}</td><td class="mono">${esc(HF.short(q.provider))}</td><td class="r">${HF.usd(q.price, 3)}</td><td class="r">${q.hoursOpen}</td><td class="r">${HF.usd(2n * q.price * BigInt(q.hoursOpen))}</td><td>${status}</td><td class="r">${btn}</td></tr>`;
    });
    $("bookTable").querySelector("tbody").innerHTML = rows.join("");
    $("bookEmpty").hidden = rows.length > 0;
    $("bookMeta").textContent = `${rows.length} open · cheapest first`;
  }
  $("bookTable").addEventListener("click", (e) => {
    const b = e.target.closest("[data-fill]");
    if (!b) return;
    fillQuote = Number(b.dataset.fill);
    $("fillId").textContent = "#" + fillQuote;
    $("fillHours").max = lastQuotes.get(fillQuote)?.hoursOpen || 1;
    $("fillHours").value = 1;
    $("fillForm").hidden = false;
    fillCost();
    $("fillHours").focus();
  });
  $("fillClose").addEventListener("click", () => ($("fillForm").hidden = true));
  function fillCost() {
    const q = lastQuotes.get(fillQuote);
    const h = Number($("fillHours").value || 0);
    $("fillCost").textContent = q && h > 0 ? HF.usd(q.price * BigInt(Math.floor(h))) : "—";
  }
  $("fillHours").addEventListener("input", fillCost);
  $("fillForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = lastQuotes.get(fillQuote);
    const h = Math.floor(Number($("fillHours").value));
    if (!q || !(h >= 1)) { toast("Pick a quote and at least one hour.", "err"); return; }
    if (h > Number(q.hoursOpen)) { toast(`This quote has ${q.hoursOpen} hours left.`, "err"); return; }
    const key = $("fillKey").value.trim();
    if (!/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]{40,}/.test(key)) { toast("Paste an OpenSSH public key (starts with ssh-ed25519 or ssh-rsa).", "err"); return; }
    if (!signer) return connect();
    if (!(await allow(HF.dep.book, q.price * BigInt(h)))) return;
    if (await tx(`Fill quote #${fillQuote}`, () => HF.book.connect(signer).fill(fillQuote, h, key))) { $("fillForm").hidden = true; show("mine"); }
  });
  function postBond() {
    const p = Number($("postPrice").value || 0), h = Number($("postHours").value || 0);
    $("postBond").textContent = p > 0 && h > 0 ? "$" + (2 * p * h).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—";
  }
  $("postPrice").addEventListener("input", postBond);
  $("postHours").addEventListener("input", postBond);
  $("postForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!signer) return connect();
    const price = toU($("postPrice").value);
    const h = Math.floor(Number($("postHours").value));
    if (Number($("postPrice").value) * h < 1) return toast("A quote must be worth at least $1 (price × hours).", "err");
    if (h > 10000) return toast("A quote can list at most 10,000 hours.", "err");
    if (!(await allow(HF.dep.book, 2n * price * BigInt(h)))) return;
    if (await tx("Post quote", () => HF.book.connect(signer).post(price, h))) $("postForm").reset(), postBond();
  });

  // ---------------------------------------------------------------- my fills
  async function endpoints(ids) {
    if (!ids.length) return {};
    const want = new Set(ids.map(Number));
    const ev = await HF.logsBack(HF.book.filters.Delivered(ids), (l) => l.length >= want.size);
    const m = {};
    for (const x of ev) m[Number(x.args.fillId)] = x.args.endpoint;
    return m;
  }
  async function mine() {
    if (!me) { // also after a wallet disconnects: do not leave its rows on screen
      for (const k of ["rentTable", "provQuotes", "provFills"]) $(k).querySelector("tbody").innerHTML = "";
      $("rentEmpty").hidden = $("provEmpty").hidden = false; $("owedBox").hidden = true;
      $("rentEmpty").textContent = "Connect a wallet to see fills you rented."; $("provEmpty").textContent = "Connect a wallet to see your quotes."; return;
    }
    const owed = await HF.book.owed(me); // a payout that could not be sent waits in the contract
    $("owedBox").hidden = owed === 0n; $("owedAmt").textContent = HF.usd(owed);
    // Only this wallet's fills and quotes, found through indexed events (not one call per fill in the book).
    const [asRenter, posted] = await Promise.all([
      HF.logsBack(HF.book.filters.Filled(null, null, me)),
      HF.logsBack(HF.book.filters.Posted(null, me)),
    ]);
    const myQids = [...new Set(posted.map((e) => Number(e.args.quoteId)))];
    const asProv = [];
    for (let i = 0; i < myQids.length; i += 100) asProv.push(...(await HF.logsBack(HF.book.filters.Filled(null, myQids.slice(i, i + 100))))); // topic lists stay short
    const fillIds = [...new Set([...asRenter, ...asProv].map((e) => Number(e.args.fillId)))].sort((a, b) => a - b);
    const fills = await Promise.all(fillIds.map(async (i) => ({ id: i, f: await HF.book.fills(i) })));
    const rent = fills.filter((x) => x.f.renter.toLowerCase() === me);
    const prov = fills.filter((x) => x.f.provider.toLowerCase() === me);
    const eps = await endpoints(rent.filter((x) => Number(x.f.state) > 0).map((x) => x.id));
    const t = now();
    $("rentTable").querySelector("tbody").innerHTML = await Promise.all(rent.reverse().map(async ({ id, f }) => {
      const st = Number(f.state);
      const end = st > 0 ? Number(await HF.book.endOf(id)) : 0;
      const lateCred = st === 0 && t > Number(f.filledAt) + CRED;
      const lateBeat = (st === 1 || st === 2) && t > Number(f.lastBeat) + BEAT && Number(f.lastBeat) + BEAT < end;
      let act = "";
      if (lateCred || lateBeat) act = `<button class="btn-solid small" data-slash="${id}">SLASH</button>`;
      else if (st === 1 && t <= Number(f.startAt) + DISPUTE) act = `<input class="inl" id="why-${id}" maxlength="200" placeholder="What is wrong?" aria-label="Dispute reason for fill ${id}" /> <button class="btn-ghost small" data-dispute="${id}">DISPUTE</button>`;
      const ep = eps[id] ? `<code>${esc(eps[id])}</code>` : st === 0 ? `due ${utc(Number(f.filledAt) + CRED)}` : "—";
      return `<tr><td>${id}</td><td>${f.quoteId}</td><td class="r">${f.hoursBought}</td><td class="r">${HF.usd(f.price * BigInt(f.hoursBought))}</td><td>${STATES[st]}</td><td>${ep}</td><td>${end ? utc(end) : "—"}</td><td class="r">${act}</td></tr>`;
    })).then((r) => r.join(""));
    $("rentEmpty").hidden = rent.length > 0;
    $("rentEmpty").textContent = "No fills from this wallet yet.";

    const myQ = (await Promise.all(myQids.map(async (id) => ({ id, q: await HF.book.quotes(id) })))).filter((x) => !x.q.closed);
    $("provQuotes").querySelector("tbody").innerHTML = myQ.map(({ id, q }) => {
      const pend = Number(q.cancelAt);
      const canW = q.hoursOpen === 0n || (pend > 0 && pend <= t);
      const act = canW ? `<button class="btn-ghost small" data-withdraw="${id}">WITHDRAW BOND</button>` : pend ? `leaves ${utc(pend)}` : `<button class="btn-ghost small" data-cancel="${id}">CANCEL</button>`;
      return `<tr><td>${id}</td><td class="r">${HF.usd(q.price, 3)}</td><td class="r">${q.hoursOpen} / ${q.hoursTotal}</td><td>${pend ? "Cancelling" : q.hoursOpen ? "Fillable" : "Sold out"}</td><td class="r">${act}</td></tr>`;
    }).join("");
    $("provFills").querySelector("tbody").innerHTML = await Promise.all(prov.reverse().map(async ({ id, f }) => {
      const st = Number(f.state);
      const earned = st > 0 ? await HF.book.earned(id) : 0n;
      const end = st > 0 ? Number(await HF.book.endOf(id)) : 0;
      let act = "";
      if (st === 0 && t <= Number(f.filledAt) + CRED) act = `<input class="inl" id="ep-${id}" maxlength="200" placeholder="ssh ubuntu@203.0.113.7 -p 22" aria-label="Endpoint for fill ${id}" /> <button class="btn-solid small" data-deliver="${id}">DELIVER</button>`;
      else if (st > 0 && st < 3 && t >= end) act = Number(f.lastBeat) + BEAT < end ? "missed a beat" : st === 2 && t < end + RULING ? "waiting for the ruling" : `<button class="btn-solid small" data-finish="${id}">FINISH</button>`;
      else if (st === 1 || st === 2) act = `<button class="btn-ghost small" data-beat="${id}">BEAT</button>` + (st === 1 && earned > f.paid ? ` <button class="btn-ghost small" data-claim="${id}">CLAIM</button>` : "");
      return `<tr><td>${id}</td><td class="mono">${esc(HF.short(f.renter))}</td><td class="r">${f.hoursBought}</td><td class="r">${HF.usd(earned)}</td><td>${STATES[st]}</td><td>${Number(f.lastBeat) ? ago(f.lastBeat) : "—"}</td><td class="r">${act}</td></tr>`;
    })).then((r) => r.join(""));
    $("provEmpty").hidden = myQ.length + prov.length > 0;
    $("provEmpty").textContent = "No quotes or fills from this wallet yet.";
  }
  $("owedBtn").addEventListener("click", () => tx("Collect payout", () => HF.book.connect(signer).collect()));
  document.querySelector('[data-view="mine"].view').addEventListener("click", async (e) => {
    const b = e.target.closest("button");
    if (!b || !signer || b.id === "owedBtn") return;
    const bk = HF.book.connect(signer);
    const d = b.dataset;
    if (d.slash) tx(`Slash fill #${d.slash}`, () => bk.slash(d.slash));
    else if (d.dispute) { const r = ($("why-" + d.dispute)?.value || "").trim(); if (!r) { toast("Say what is wrong with the endpoint first.", "err"); $("why-" + d.dispute)?.focus(); return; } tx(`Dispute fill #${d.dispute}`, () => bk.dispute(d.dispute, r)); }
    else if (d.withdraw) tx(`Withdraw bond #${d.withdraw}`, () => bk.withdraw(d.withdraw));
    else if (d.cancel) tx(`Cancel quote #${d.cancel}`, () => bk.cancel(d.cancel));
    else if (d.deliver) { const ep = ($("ep-" + d.deliver)?.value || "").trim(); if (!ep) { toast("Enter the endpoint the renter connects to.", "err"); $("ep-" + d.deliver)?.focus(); return; } tx(`Deliver fill #${d.deliver}`, () => bk.deliver(d.deliver, ep)); }
    else if (d.finish) tx(`Finish fill #${d.finish}`, () => bk.finish(d.finish));
    else if (d.beat) tx(`Beat fill #${d.beat}`, () => bk.beat(d.beat));
    else if (d.claim) tx(`Claim fill #${d.claim}`, () => bk.claim(d.claim));
  });

  // ---------------------------------------------------------------- index
  async function index(snap) {
    const n = snap ? snap.nPrints : 0;
    const from = Math.max(0, n - 96);
    const ps = await Promise.all([...Array(n - from).keys()].map((i) => HF.book.prints(from + i)));
    let txs = {};
    try { const ev = await HF.logsBack(HF.book.filters.Printed(), (l) => l.length && Number(l[0].args.printId) <= from); for (const e of ev) txs[Number(e.args.printId)] = e.transactionHash; } catch {}
    const txl = (i) => txs[i] ? (HF.explorer("tx", txs[i]) ? `<a class="mono" href="${HF.explorer("tx", txs[i])}" target="_blank" rel="noopener">${txs[i].slice(0, 10)}…</a>` : `<span class="mono">${txs[i].slice(0, 10)}…</span>`) : "—";
    $("printTable").querySelector("tbody").innerHTML = ps.map((p, i) => `<tr><td>${from + i}</td><td>${utc(p.printedAt)}</td><td class="r">${p.index > 0n ? HF.usd(p.index, 3) : "no supply"}</td><td class="r">${p.depth}</td><td class="r">${p.open}</td><td>${p.thin ? '<span class="pill warn">thin</span>' : '<span class="pill">full 500</span>'}</td><td>${txl(from + i)}</td></tr>`).reverse().join("");
    $("printEmpty").hidden = n > 0;
    const due = !snap?.last || now() >= Number(snap.last.printedAt) + PRINT_EVERY;
    $("printBtn").disabled = !due;
    const pts = ps.filter((p) => p.index > 0n).map((p) => Number(E.formatUnits(p.index, 6)));
    const svg = $("chart");
    if (pts.length < 2) { svg.innerHTML = `<text x="450" y="115" text-anchor="middle" class="chart-empty">${pts.length ? "One print so far" : "No prints with depth yet"}</text>`; return; }
    const lo = Math.min(...pts), hi = Math.max(...pts), pad = (hi - lo) * 0.15 || 0.05;
    const y = (v) => 200 - ((v - (lo - pad)) / (hi - lo + 2 * pad)) * 180;
    const x = (i) => 10 + (i / (pts.length - 1)) * 880;
    const d = pts.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join(" ");
    svg.innerHTML = `<path d="${d}" class="chart-line"/><text x="890" y="${y(pts.at(-1)) - 8}" text-anchor="end" class="chart-label">$${pts.at(-1).toFixed(3)}</text>`;
  }
  $("printBtn").addEventListener("click", () => tx("Print index", () => HF.book.connect(signer).print()));

  // ---------------------------------------------------------------- perp
  async function perp() {
    const [m, fr, vault, ls, ss, cap, maxH] = await Promise.all([HF.perp.mark(), HF.perp.fundingRate(), HF.perp.vaultValue(), HF.perp.longSize(), HF.perp.shortSize(), HF.perp.sideCap(), HF.perp.maxSide()]);
    $("pMark").textContent = m.price > 0n ? HF.usd(m.price, 3) : "—";
    $("pFunding").textContent = (Number(fr) / 1e6 / 100).toFixed(4) + "%";
    $("pVault").textContent = HF.usd(vault);
    $("pSkew").textContent = `${HF.hrs(ls)} / ${HF.hrs(ss)}`;
    $("pCap").textContent = HF.usd([vault / 2n, cap, ...(m.price > 0n ? [(maxH * m.price) / 1000000n] : [])].reduce((a, b) => (b < a ? b : a)), 0);
    $("pState").textContent = m.live ? "Live" : "Frozen";
    $("pState").className = "pill " + (m.live ? "" : "warn");
    $("pWhy").textContent = m.live ? "New positions open at the mark or what the book already shows, whichever is worse for you, moved by the skew, plus a 0.10% fee. Closing works the same way." : "Frozen until the last four prints (one hour) are all full 500-hour windows and the newest is under 30 minutes old. Closing still works at the last good mark.";
    if (me) {
      const [p, sh, tot] = await Promise.all([HF.perp.positions(me), HF.perp.shares(me), HF.perp.totalShares()]);
      $("lpMine").textContent = tot > 0n ? `${(Number((sh * 10000n) / tot) / 100).toFixed(2)}% · ${HF.usd(await HF.perp.withdrawQuote(sh))}` : "—";
      if (p.size > 0n) {
        const eq = await HF.perp.closeQuote(me);
        $("posSide").textContent = p.isLong ? "Long" : "Short";
        $("posSize").textContent = HF.hrs(p.size) + " hrs";
        $("posEntry").textContent = HF.usd(p.entry, 3);
        $("posEq").textContent = HF.usd(eq.equity < 0n ? 0n : eq.equity);
        $("posPnl").textContent = `${HF.usd(eq.pnl)} / ${HF.usd(-eq.funding)}`;
        $("closeBtn").hidden = false;
      } else { ["posSize", "posEntry", "posEq", "posPnl"].forEach((k) => ($(k).textContent = "—")); $("posSide").textContent = "None"; $("closeBtn").hidden = true; }
    }
    else { $("lpMine").textContent = "—"; ["posSize", "posEntry", "posEq", "posPnl"].forEach((k) => ($(k).textContent = "—")); $("posSide").textContent = "None"; $("closeBtn").hidden = true; }
    await openQuote();
  }
  document.querySelectorAll(".seg [data-side]").forEach((b) => b.addEventListener("click", () => {
    side = b.dataset.side;
    document.querySelectorAll(".seg [data-side]").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    openQuote();
  }));
  let quoteNo = 0, shortOk = null;
  async function openQuote() {
    const no = ++quoteNo, size = Number($("oSize").value || 0), margin = Number($("oMargin").value || 0), units = toU(size);
    const none = () => { $("oPrice").textContent = "—"; $("oLev").textContent = "—"; return null; };
    if (!HF.perp || units === 0n) return none();
    let q; try { q = await HF.perp.quote(side === "long", units); } catch { return no === quoteNo ? none() : null; }
    if (no !== quoteNo) return q; // a newer keystroke already asked again
    const notional = Number(E.formatUnits(q.price, 6)) * size;
    $("oPrice").textContent = q.price > 0n ? HF.usd(q.price, 3) : "—";
    $("oLev").textContent = margin > 0 ? `${(notional / margin).toFixed(2)}× · ${HF.usd(q.fee)}` : "—";
    return q;
  }
  $("oSize").addEventListener("input", openQuote);
  $("oMargin").addEventListener("input", openQuote);
  $("openForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!signer) return connect();
    const q = await openQuote();
    if (!q || q.price === 0n) { toast(REASONS.Frozen, "err"); return; }
    const margin = toU($("oMargin").value);
    if (margin < 1000000n) { toast("Margin is at least 1 USDG.", "err"); return; }
    const limit = side === "long" ? (q.price * 101n) / 100n : (q.price * 99n) / 100n; // 1% slippage
    if (!(await allow(HF.dep.perp, margin + q.fee * 2n))) return;
    tx(`Open ${side}`, () => HF.send(HF.perp.connect(signer), "open", side === "long", toU($("oSize").value), margin, limit));
  });
  $("closeBtn").addEventListener("click", async () => {
    const p = await HF.perp.positions(me);
    const eq = await HF.perp.closeQuote(me);
    const limit = p.isLong ? (eq.exitPrice * 99n) / 100n : (eq.exitPrice * 101n) / 100n;
    // a profit is paid from the vault's cash: if that is short, say so and only take less on a second click
    const fee = (p.size * eq.exitPrice) / 1000000n / 1000n, slip = (p.size * eq.exitPrice) / 1000000n / 100n, cash = (await HF.perp.lpCash()) + p.margin;
    const due = eq.equity > fee ? eq.equity - fee : 0n, out = due > cash ? cash : due;
    if (due > cash && shortOk !== cash) { shortOk = cash; toast(`The vault can only pay ${HF.usd(cash)} of your ${HF.usd(due)} until other positions close. Wait, or click again to take it.`, "err"); return; }
    tx("Close position", () => HF.send(HF.perp.connect(signer), "close", limit, due > cash ? (out * 99n) / 100n : out > slip ? out - slip : 0n));
  });
  $("lpForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!signer) return connect();
    const amt = toU($("lpAmt").value);
    if (amt === 0n) { toast("Enter an amount in USDG.", "err"); return; }
    if ((await HF.perp.depositQuote(amt)) === 0n) { toast("The vault cannot take this deposit: the first one must be more than $1, and a vault that owes more than it holds takes none.", "err"); return; }
    if (!(await allow(HF.dep.perp, amt))) return;
    const min = ((await HF.perp.depositQuote(amt)) * 99n) / 100n; // 1% slippage
    tx("Deposit to vault", () => HF.perp.connect(signer).deposit(amt, min));
  });
  $("lpOut").addEventListener("click", async () => {
    if (!signer) return connect();
    const sh = await HF.perp.shares(me);
    if (sh === 0n) { toast("This wallet has no vault shares.", "err"); return; }
    const min = ((await HF.perp.withdrawQuote(sh)) * 99n) / 100n; // 1% slippage
    tx("Withdraw from vault", () => HF.perp.connect(signer).withdraw(sh, min));
  });

  // ---------------------------------------------------------------- loop
  // a click whose price lookup failed says so instead of doing nothing
  addEventListener("unhandledrejection", (e) => { console.warn(e.reason); toast(reason(e.reason), "err"); });
  let busy = false;
  async function refresh() {
    if (busy || !HF.book) return;
    busy = true;
    try {
      const snap = await strip();
      const v = document.querySelector(".view:not([hidden])")?.dataset.view;
      if (v === "book") await book();
      else if (v === "mine") await mine();
      else if (v === "index") await index(snap);
      else if (v === "perp") await perp();
      $("net").textContent = `${HF.dep.chainName || "Robinhood Chain"} · connected`;
      $("net").className = "net ok";
    } catch (e) {
      $("net").textContent = "RPC unreachable";
      $("net").className = "net bad";
      console.warn(e);
    } finally { busy = false; }
  }

  $("connect").addEventListener("click", connect);
  HF.ready.then((dep) => {
    if (!dep) {
      $("net").textContent = "Not deployed yet";
      const n = $("notice");
      n.hidden = false;
      n.textContent = "The Crepusa contracts are not on Robinhood Chain yet. This page goes live with real data the moment they are deployed; nothing here is simulated.";
      document.querySelectorAll("form button, #printBtn").forEach((b) => (b.disabled = true));
      return;
    }
    const link = (k, a) => (HF.explorer("address", a) ? `<a href="${HF.explorer("address", a)}" target="_blank" rel="noopener">${k} ${HF.short(a)}</a>` : `${k} <span class="mono">${a}</span>`);
    $("contracts").innerHTML = [link("CrepusaBook", dep.book), link("CrepusaPerp", dep.perp), link("USDG", dep.stable), link("Arbiter", dep.arbiter)].join("<span class='sep'>/</span>");
    const v = location.hash.slice(1);
    show(["book", "mine", "index", "perp"].includes(v) ? v : "book");
    setInterval(refresh, 15000);
    // a wallet that already approved this site reconnects after a reload (and after the reload a chain switch causes), without a prompt
    if (window.ethereum) window.ethereum.request({ method: "eth_accounts" }).then(async (accts) => {
      if (!accts?.length || signer) return;
      const cur = await window.ethereum.request({ method: "eth_chainId" });
      if (Number(cur) === Number(dep.chainId)) connect();
    }).catch(() => {});
    setInterval(() => { const s = $("sNext").textContent; if (/^\d+:\d\d$/.test(s)) { let [m, x] = s.split(":").map(Number); x--; if (x < 0) { m--; x = 59; } $("sNext").textContent = m < 0 ? "due now" : `${m}:${String(x).padStart(2, "0")}`; } }, 1000);
  });
})();
