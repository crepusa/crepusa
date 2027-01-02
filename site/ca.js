/* Crepusa: the $CREPUSA contract address on both pages once the owner saves it in the studio (/studio),
   and every burn of it on chain. Until then it says "CA coming soon" and the burns section stays hidden.
   An open page picks the address up by itself, and a failed check never claims the token is not out yet. */
(() => {
  const $ = (id) => document.getElementById(id), chip = $("caChip"), mob = $("caMobile"), foot = $("caFoot"), app = $("caApp");
  if (!chip && !app) return;
  const https = (u) => /^https:\/\//.test(u || "");

  async function copy(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* in-app browsers often refuse: use the old way */ }
    const a = document.createElement("textarea"); a.value = text; a.readOnly = true; a.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.append(a); a.select(); a.setSelectionRange(0, text.length);
    let ok = false; try { ok = document.execCommand("copy"); } catch {} a.remove(); return ok;
  }
  /** Copies on click and says so; if the browser refuses, `el` shows the full address to copy by hand. */
  function copies(btn, el, ca) {
    const text = el.textContent, label = btn.getAttribute("aria-label"); let timer;
    btn.onclick = async () => {
      const ok = await copy(ca); clearTimeout(timer);
      el.textContent = ok ? "Copied ✓" : ca; el.classList.toggle("full", !ok); btn.classList.toggle("ok", ok); btn.setAttribute("aria-label", ok ? "Copied" : ca);
      if (ok) timer = setTimeout(() => { el.textContent = text; btn.classList.remove("ok"); btn.setAttribute("aria-label", label); }, 1600);
    };
  }
  const say = (text) => {
    if (chip) chip.querySelector(".ca-addr").textContent = text;
    if (mob) { mob.textContent = "$CREPUSA · " + text; mob.disabled = true; mob.hidden = false; }
    if (foot) foot.textContent = text;
  };

  function show(t) {
    const sym = "$" + (t.symbol || "CREPUSA"), short = t.ca.slice(0, 6) + "…" + t.ca.slice(-4), scan = `${t.explorer || "https://robinhoodchain.blockscout.com"}/token/${t.ca}`;
    const link = (a, href, text) => { if (!a) return; if (https(href)) { a.href = href; if (text) a.textContent = text; a.hidden = false; } else a.hidden = true; };
    if (chip) {
      chip.classList.remove("soon"); chip.title = `${sym} ${t.ca}`; chip.querySelector(".ca-k").textContent = sym;
      const addr = chip.querySelector(".ca-addr"), btn = chip.querySelector(".ca-copy"); addr.textContent = short; btn.hidden = false; copies(btn, addr, t.ca);
      link(chip.querySelector(".ca-buy"), t.buy);
    }
    if (mob) { mob.textContent = `${sym} CA ${t.ca.slice(0, 8)}…${t.ca.slice(-6)} · copy`; mob.disabled = false; mob.hidden = false; copies(mob, mob, t.ca); link($("caMobileBuy"), t.buy, `Buy ${sym} →`); }
    if (foot) { const a = document.createElement("a"); a.textContent = `CA ${short} ↗`; a.target = "_blank"; a.rel = "noopener"; a.href = scan; foot.replaceChildren(a); foot.classList.remove("soon"); }
    if (app) {
      app.querySelector(".ca-k").textContent = sym; const addr = app.querySelector(".ca-addr"), btn = app.querySelector(".ca-copy"); addr.textContent = t.ca; btn.hidden = false; copies(btn, addr, t.ca);
      link(app.querySelector(".ca-buy"), t.buy); app.hidden = false;
    }
    burns(t);
  }

  // before launch: once a minute while the page is in view. After a failed check: again in 5 seconds. Once live with its Buy link: stop.
  let busy = false;
  async function check() {
    if (busy || document.hidden) return; busy = true; let wait = 60000;
    try {
      const r = await fetch("/api/token", { cache: "no-cache" }); if (!r.ok) throw new Error(r.status);
      const t = await r.json();
      if (t.live && /^0x[0-9a-fA-F]{40}$/.test(t.ca || "")) { show(t); wait = t.partial ? 8000 : https(t.buy) ? 0 : 60000; }
      else say("CA coming soon");
    } catch { if (!chip || chip.classList.contains("soon")) say("Checking the CA…"); wait = 5000; }
    busy = false; if (wait) timer = setTimeout(check, wait); else done = true;
  }
  let timer, done = false;
  document.addEventListener("visibilitychange", () => { if (!document.hidden && !done) { clearTimeout(timer); check(); } });
  check();

  function burns(t) {
    const sec = $("burns"), b = t.burned;
    if (!sec || !b || !(Number(b.total) > 0)) return;
    const sym = "$" + (t.symbol || "CREPUSA"), n = (x) => Number(x).toLocaleString("en-US", { maximumFractionDigits: 0 });
    const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
    const kinds = {}; for (const x of t.burns || []) kinds[(x.burnTx || "").toLowerCase()] = x.kind;
    const label = (x) => kinds[x.tx.toLowerCase()] === "buyback" ? "Buyback and burn" : kinds[x.tx.toLowerCase()] ? "Supply burn" : "Burn from wallet";
    $("bnTotal").textContent = n(b.total);
    $("bnPct").textContent = b.pctOfSupply != null ? `${Number(b.pctOfSupply).toFixed(2)}%` : "—";
    $("bnList").innerHTML = (b.txs || []).map((x) => `<li><a href="${esc(x.url || (t.explorer + "/tx/" + x.tx))}" target="_blank" rel="noopener"><span class="bn-what">${label(x)}</span><b>${n(x.amount)} ${sym}</b><span class="bn-when">${x.t ? esc(String(x.t).slice(0, 16).replace("T", " ")) + " UTC · " : ""}${esc(String(x.tx || "").slice(0, 10))}…</span></a></li>`).join("");
    sec.hidden = false;
  }
})();
