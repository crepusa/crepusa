(() => {
  const NOTES = {
    post: "A quote is a binding offer: hours of one H100 80GB SXM at a USDG price per hour, locked with a bond worth twice the quote. Cancelling takes 15 minutes, so a quote can't disappear right before a print.",
    fill: "Any wallet can fill an open quote at its posted price, paying into escrow and handing over an SSH public key. The provider can't pick who rents or reprice once a fill lands.",
    stream: "Escrow pays the provider for each minute of proven uptime. The provider claims as it goes; whatever is not proven goes back to the renter if the fill is slashed.",
    prove: "The provider agent on the machine adds the renter's key, posts the endpoint on-chain within 10 minutes, then calls beat() at least every 5 minutes while the GPU health check passes.",
    slash: "Miss the endpoint deadline or a heartbeat and anyone can slash: the renter gets the unearned payment plus the fill's 2× bond, the provider's other quotes are pulled and it is blacklisted for 7 days.",
    index: "Every 15 minutes anyone can call print(): the cheapest 500 fillable GPU-hours are averaged, weighted by hours, and stored on-chain. That record is what the perp reads.",
  };
  const order = Object.keys(NOTES);
  const tabs = [...document.querySelectorAll("[data-tab]")];
  const nodes = [...document.querySelectorAll("[data-node]")];
  const note = document.getElementById("tabNote");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  let current = "post", auto = !reduce, timer;

  function activate(id) {
    current = id;
    tabs.forEach(b => b.setAttribute("aria-selected", String(b.dataset.tab === id)));
    nodes.forEach(n => n.classList.toggle("on", n.dataset.node === id));
    note.textContent = NOTES[id];
    drawWires();
  }
  function stopAuto() { auto = false; clearInterval(timer); }
  tabs.forEach(b => b.addEventListener("click", () => { stopAuto(); activate(b.dataset.tab); }));
  nodes.forEach(n => n.addEventListener("click", () => { stopAuto(); activate(n.dataset.node); }));
  document.querySelectorAll("[data-go]").forEach(a => a.addEventListener("click", () => { stopAuto(); activate(a.dataset.go); }));

  // wires between the six steps, measured from the cards themselves
  const flow = document.getElementById("flow");
  const svg = document.getElementById("wires");
  function drawWires() {
    if (!flow || getComputedStyle(svg).display === "none") return;
    const f = flow.getBoundingClientRect();
    const r = nodes.map(n => { const b = n.getBoundingClientRect(); return { l: b.left - f.left, r: b.right - f.left, t: b.top - f.top, b: b.bottom - f.top }; });
    const active = order.indexOf(current);
    let out = "";
    for (let i = 0; i < r.length - 1; i++) {
      const a = r[i], c = r[i + 1];
      let d;
      if (Math.abs(a.t - c.t) < 4) {
        const y = (a.t + a.b) / 2;
        d = `M${a.r} ${y} L${c.l} ${y}`;
      } else {
        const x1 = (a.l + a.r) / 2, x2 = (c.l + c.r) / 2, mid = (a.b + c.t) / 2;
        d = `M${x1} ${a.b} L${x1} ${mid - 14} C${x1} ${mid} ${x1} ${mid} ${x1 - 14} ${mid} L${x2 + 14} ${mid} C${x2} ${mid} ${x2} ${mid} ${x2} ${mid + 14} L${x2} ${c.t}`;
      }
      out += `<path d="${d}"${i === active - 1 ? ' class="flowing"' : ""}/>`;
    }
    svg.innerHTML = out;
  }
  addEventListener("resize", drawWires);
  document.fonts && document.fonts.ready.then(drawWires);

  activate("post");
  if (auto) timer = setInterval(() => { if (auto) activate(order[(order.indexOf(current) + 1) % order.length]); }, 4000);

  // next 15-minute print slot (UTC clock); the index itself goes live at launch
  const slot = document.getElementById("slot");
  const bars = [...document.querySelectorAll(".bars i")];
  function tick() {
    const now = new Date();
    const secs = 900 - ((now.getUTCMinutes() % 15) * 60 + now.getUTCSeconds());
    slot.textContent = `${String(Math.floor(secs / 60)).padStart(2, "0")}:${String(secs % 60).padStart(2, "0")}`;
    const q = Math.min(3, Math.floor((900 - secs) / 225));
    bars.forEach((b, i) => b.classList.toggle("on", i === q));
  }
  tick(); setInterval(tick, 1000);

  // FAQ
  document.querySelectorAll(".faq-item button").forEach(btn => btn.addEventListener("click", () => {
    const item = btn.closest(".faq-item"), open = btn.getAttribute("aria-expanded") === "true";
    btn.setAttribute("aria-expanded", String(!open));
    item.querySelector(".panel").hidden = open;
    item.querySelector("i").textContent = open ? "+" : "−";
    item.classList.toggle("open", !open);
  }));

  // one reveal per section heading block
  if (!reduce && "IntersectionObserver" in window) {
    const els = document.querySelectorAll(".how-head,.flow,.cta,.center-head,.rules-h,.stats,.guards");
    const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); if (e.target === flow) setTimeout(drawWires, 650); } }), { threshold: .15 });
    els.forEach(el => { el.classList.add("rv"); io.observe(el); });
  }

  // Live index from the CrepusaBook contract (raw JSON-RPC through /rpc, no wallet library on this page)
  const live = document.getElementById("liveIdx");
  const list = document.getElementById("onchainList");
  const chainNote = document.getElementById("onchainNote");
  const word = (hex, i) => BigInt("0x" + hex.slice(2 + i * 64, 2 + (i + 1) * 64));
  const usd = (v) => "$" + (Number(v) / 1e6).toFixed(2);
  async function call(to, data) {
    const r = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] }) });
    const j = await r.json();
    if (!j.result || j.result === "0x") throw new Error("no result");
    return j.result;
  }
  const PRINTED = "0xa3c79b51cda0d15f6055c3c623a6ef049013520aded1ea9f0fff1114a81c2586";
  const ago = (t) => { const m = Math.max(0, Math.round((Date.now() / 1000 - t) / 60)); return m < 1 ? "just now" : m < 90 ? m + " min ago" : Math.round(m / 60) + " h ago"; };
  async function rpcCall(method, params) {
    const r = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await r.json()).result;
  }
  async function liveIndex(dep) {
    try {
      const pv = await call(dep.book, "0xefae2305");
      const c = await call(dep.book, "0x817cc1ea");
      const nQ = word(c, 0), nF = word(c, 1), n = word(c, 2);
      let txt = `BOOK ${word(pv, 2)} FILLABLE HRS · NO PRINTS YET`;
      let lastAt = 0, lastThin = true, lastIdx = 0n, lastDepth = 0n;
      if (n > 0n) {
        const p = await call(dep.book, "0x873e1db8" + (n - 1n).toString(16).padStart(64, "0"));
        lastAt = Number(word(p, 0)); lastIdx = word(p, 1); lastDepth = word(p, 2); lastThin = word(p, 4) === 1n;
        txt = `KEEPER · PRINT #${n - 1n} · ${ago(lastAt).toUpperCase()} · ${lastIdx > 0n ? usd(lastIdx) : "NO SUPPLY"}${lastThin ? " · THIN" : ""} · ${lastDepth}/500 HRS`;
      }
      live.textContent = txt;
      const st = document.getElementById("chainStats");
      if (st) st.innerHTML = [[String(nQ), "quotes posted"], [String(nF), "fills"], [String(n), "index prints"], [n > 0n ? ago(lastAt) : "—", "last print"]].map(([b, l]) => `<div><b>${b}</b><span>${l}</span></div>`).join("");
      const list2 = document.getElementById("printList");
      if (list2 && n === 0n) list2.innerHTML = "<li><span>No prints yet: the keeper prints every 15 minutes once the book is open.</span></li>";
      if (list2 && n > 0n) {
        const head = await rpcCall("eth_blockNumber", []);
        // newest first, at most 9M blocks per request (the RPC caps one getLogs at 10M)
        let logs = [], to = Number(head), start = Number(dep.block);
        while (to >= start && logs.length < 5) {
          const from = Math.max(start, to - 8_999_999);
          const part = await rpcCall("eth_getLogs", [{ address: dep.book, topics: [PRINTED], fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16) }]);
          if (!Array.isArray(part)) break;
          logs = part.concat(logs); to = from - 1;
        }
        if (Array.isArray(logs)) {
          list2.innerHTML = logs.slice(-5).reverse().map((l) => {
            const id = BigInt(l.topics[1]), d = l.data, idx = word(d, 0), depth = word(d, 1), thin = word(d, 3) === 1n;
            return `<li><span>Print #${id}</span><a href="${dep.explorer}/tx/${l.transactionHash}" target="_blank" rel="noopener">${l.transactionHash.slice(0, 14)}…${l.transactionHash.slice(-6)}</a><em>${idx > 0n ? usd(idx) : "no supply"} · ${depth}/500 hrs${thin ? " · thin" : ""}</em></li>`;
          }).join("");
        }
      }
    } catch {
      const l2 = document.getElementById("printList");
      if (l2 && /Reading the chain/.test(l2.textContent)) l2.innerHTML = "<li><span>The chain is not answering right now. Prints are also on the explorer.</span></li>";
    }
  }
  const noPrints = () => { const l = document.getElementById("printList"); if (l) l.innerHTML = "<li><span>No prints yet: the index starts when the contracts go live.</span></li>"; };
  fetch("/deployment.json", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((dep) => {
    if (!dep || !dep.book) return noPrints();
    if (Number(dep.chainId) === 4663 && !dep.explorer) dep.explorer = "https://robinhoodchain.blockscout.com";
    const ex = dep.explorer;
    const item = (k, a, src) => `<li><span>${k}</span>${ex ? `<a href="${ex}/address/${a}" target="_blank" rel="noopener">${a}</a>` : `<code>${a}</code>`}${src ? ` <a class="src" href="https://repo.sourcify.dev/${dep.chainId}/${a}" target="_blank" rel="noopener">source ✓</a>` : ""}</li>`;
    chainNote.textContent = `Deployed ${dep.deployedAt.slice(0, 10)}, source verified on Sourcify. The book opens with the first provider: until 500 fillable hours are listed, every print is recorded as thin and the perp stays frozen.`;
    list.innerHTML = [item("CrepusaBook", dep.book, 1), item("CrepusaPerp", dep.perp, 1), item("USDG", dep.stable), item("Arbiter", dep.arbiter)].join("");
    liveIndex(dep);
    setInterval(() => liveIndex(dep), 60000);
  }).catch(noPrints);

  // demo films: load on demand, play while visible
  const CAPS = {
    post: "A provider posts 220 H100 hours at $2.05 and locks a $902 bond, twice the quote. The book re-sorts cheapest first.",
    fill: "A renter takes 3 hours, pastes an SSH public key and pays $6.15 into escrow. The 10-minute endpoint clock starts.",
    deliver: "The provider agent (terminal, bottom right) adds the key, posts the endpoint, then beats and claims on-chain. Sped up 2×.",
    slash: "The agent stops and a heartbeat is missed. The renter slashes and gets $18.21 back: the unserved payment plus the 2× bond.",
    index: "Anyone can print once 15 minutes have passed: the cheapest 500 fillable hours, weighted by depth, become the new point.",
    perp: "With four full prints in the last hour the perp is live: a 400-hour long opens at the skewed price, then closes.",
  };
  const vid = document.getElementById("demoVid");
  const cap = document.getElementById("demoCap");
  const filmTabs = [...document.querySelectorAll("[data-film]")];
  let film = "post", seen = false;
  function load(name, play) {
    film = name;
    filmTabs.forEach((b) => b.setAttribute("aria-selected", String(b.dataset.film === name)));
    cap.textContent = CAPS[name];
    vid.poster = `video/${name}.jpg?v=7`;
    vid.src = `video/${name}.mp4?v=7`;
    if (play && !reduce) vid.play().catch(() => {});
  }
  filmTabs.forEach((b) => b.addEventListener("click", () => load(b.dataset.film, true)));
  cap.textContent = CAPS.post;
  if ("IntersectionObserver" in window) {
    new IntersectionObserver((es) => es.forEach((e) => {
      if (e.isIntersecting) { if (!seen) { seen = true; load(film, true); } else if (!reduce) vid.play().catch(() => {}); }
      else vid.pause();
    }), { threshold: 0.35 }).observe(vid);
  } else load("post", false);
  if (reduce) vid.controls = true;
})();
