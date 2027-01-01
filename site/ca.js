/* Crepusa: the $CREPUSA contract address in the top bar once the owner saves it in the studio (/studio),
   and every burn of it on chain. Until then the chip says "CA coming soon" and the burns section stays hidden. */
(() => {
  const chip = document.getElementById("caChip"); if (!chip) return;
  fetch("/api/token", { cache: "no-cache" }).then((r) => r.ok && r.json()).then((t) => {
    if (!t || !t.live || !/^0x[0-9a-fA-F]{40}$/.test(t.ca || "")) return;
    chip.classList.remove("soon");
    chip.querySelector(".ca-k").textContent = "$" + (t.symbol || "CREPUSA");
    chip.querySelector(".ca-addr").textContent = t.ca.slice(0, 6) + "…" + t.ca.slice(-4);
    chip.title = "$" + (t.symbol || "CREPUSA") + " " + t.ca;
    const buy = chip.querySelector(".ca-buy");
    if (t.buy && /^https:\/\//.test(t.buy)) { buy.href = t.buy; buy.hidden = false; }
    const btn = chip.querySelector(".ca-copy"); btn.hidden = false;
    btn.onclick = () => navigator.clipboard?.writeText(t.ca).then(() => {
      btn.classList.add("ok"); btn.setAttribute("aria-label", "Copied");
      setTimeout(() => { btn.classList.remove("ok"); btn.setAttribute("aria-label", "Copy the contract address"); }, 1600);
    });
    const m = document.getElementById("caMobile");
    if (m) {
      m.textContent = `$${t.symbol || "CREPUSA"} CA ${t.ca.slice(0, 8)}…${t.ca.slice(-6)} · copy`; m.hidden = false;
      const mb = document.getElementById("caMobileBuy");
      if (mb && t.buy && /^https:\/\//.test(t.buy)) { mb.href = t.buy; mb.textContent = `Buy $${t.symbol || "CREPUSA"} →`; mb.hidden = false; }
      m.onclick = () => navigator.clipboard?.writeText(t.ca).then(() => { const o = m.textContent; m.textContent = "Copied ✓"; setTimeout(() => (m.textContent = o), 1600); });
    }
    burns(t);
  }).catch(() => {});

  function burns(t) {
    const sec = document.getElementById("burns"), b = t.burned;
    if (!sec || !b || !(Number(b.total) > 0)) return;
    const sym = "$" + (t.symbol || "CREPUSA"), n = (x) => Number(x).toLocaleString("en-US", { maximumFractionDigits: 0 });
    const esc = (x) => String(x ?? "").replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));
    const kinds = {}; for (const x of t.burns || []) kinds[(x.burnTx || "").toLowerCase()] = x.kind;
    const label = (x) => kinds[x.tx.toLowerCase()] === "buyback" ? "Buyback and burn" : kinds[x.tx.toLowerCase()] ? "Supply burn" : "Burn from wallet";
    document.getElementById("bnTotal").textContent = n(b.total);
    document.getElementById("bnPct").textContent = b.pctOfSupply != null ? `${Number(b.pctOfSupply).toFixed(2)}%` : "—";
    document.getElementById("bnList").innerHTML = (b.txs || []).map((x) => `<li><a href="${esc(x.url || (t.explorer + "/tx/" + x.tx))}" target="_blank" rel="noopener"><span class="bn-what">${label(x)}</span><b>${n(x.amount)} ${sym}</b><span class="bn-when">${x.t ? esc(String(x.t).slice(0, 16).replace("T", " ")) + " UTC · " : ""}${esc(String(x.tx || "").slice(0, 10))}…</span></a></li>`).join("");
    sec.hidden = false;
  }
})();
