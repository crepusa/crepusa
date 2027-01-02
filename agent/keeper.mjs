#!/usr/bin/env node
// Crepusa keeper: prints the index every 15 minutes and slashes fills whose provider missed a deadline.
// Anyone can run it; the contract decides what is allowed. Slash proceeds always go to the renter, never the keeper.
//
// After each print it pokes the perp, so the mark's 2%-per-interval move limit is measured from a fresh base.
//
// It also liquidates perp positions under maintenance (the reward goes to this wallet), and skips printing an
// empty book twice in a row, which would only burn gas.
//
// Env: CREPUSA_RPC, CREPUSA_BOOK and CREPUSA_PERP (or CREPUSA_DEPLOYMENT), KEEPER_KEY_FILE (default ~/.crepusa-keeper/key),
//      KEEPER_TICK seconds between checks (default 60)
//
// Deadlines are judged against the latest block's timestamp, the clock the contract uses, not this machine's clock.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { BOOK, PERP } from "./abi.mjs";

const env = process.env;
const RPC = env.CREPUSA_RPC || "https://rpc.mainnet.chain.robinhood.com";
const dep = env.CREPUSA_DEPLOYMENT ? JSON.parse(fs.readFileSync(env.CREPUSA_DEPLOYMENT, "utf8")) : {};
const BOOK_ADDR = env.CREPUSA_BOOK || dep.book;
const PERP_ADDR = env.CREPUSA_PERP || dep.perp;
const KEY_FILE = env.KEEPER_KEY_FILE || path.join(os.homedir(), ".crepusa-keeper/key");
if (!BOOK_ADDR) { console.error("Set CREPUSA_BOOK or CREPUSA_DEPLOYMENT."); process.exit(1); }

const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 }); // no cached nonce: transactions follow each other quickly
const wallet = new ethers.Wallet(fs.readFileSync(KEY_FILE, "utf8").trim(), provider);
const signer = new ethers.NonceManager(wallet); // several transactions per tick: keep nonces in order
const book = new ethers.Contract(BOOK_ADDR, BOOK, signer);
const perp = PERP_ADDR ? new ethers.Contract(PERP_ADDR, PERP, signer) : null;
const log = (...a) => console.log(new Date().toISOString(), ...a);
// The estimate can be made just before a 15-minute boundary and mined just after it, when the mark is also written: leave room.
const send = async (c, fn, ...args) => c[fn](...args, { gasLimit: ((await c[fn].estimateGas(...args)) * 13n) / 10n + 40_000n });
const why = (e) => [e.shortMessage || e.message, e.error?.message].filter(Boolean).join(": ");
// reads run in parallel, 20 at a time, so a crowd of tiny fills or traders cannot make the keeper late
async function readAll(ids, fn) { const out = []; for (let i = 0; i < ids.length; i += 20) out.push(...(await Promise.all(ids.slice(i, i + 20).map(async (id) => [id, await fn(id)])))); return out; }
const CRED = 600, BEAT = 300;
const LOW_GAS = ethers.parseEther(env.KEEPER_LOW_ETH || "0.00005");
let from = 0, scanned = Math.max(0, Number(env.KEEPER_FROM_BLOCK || dep.block || 0)), lowAt = 0;
const traders = new Set(), closed = new Set();

// Traders come from Opened events; the public RPC answers at most 10M blocks per getLogs.
async function liquidations(head) {
  while (scanned <= head) {
    const to = Math.min(head, scanned + 8_999_999);
    for (const e of await perp.queryFilter(perp.filters.Opened(), scanned, to)) traders.add(e.args.trader);
    scanned = to + 1;
  }
  for (const [t, [pos, due]] of await readAll([...traders], (a) => Promise.all([perp.positions(a), perp.liquidatable(a)]))) {
    if (pos.size === 0n) { traders.delete(t); continue; } // a new Opened event adds them again
    if (!due) continue;
    try { const tx = await send(perp, "liquidate", t); await tx.wait(1, 90_000); log("liquidated", t, tx.hash); }
    catch (e) { signer.reset(); log("liquidate", t, "failed:", why(e)); }
  }
}

async function tick() {
  const head = await provider.getBlock("latest"), now = Number(head.timestamp);
  if (now - lowAt > 3600 && (await provider.getBalance(wallet.address)) < LOW_GAS) { lowAt = now; log("WARNING: gas is running low, send ETH to", wallet.address); }
  const { nFills, nPrints } = await book.counts();
  const last = Number(nPrints) ? await book.prints(Number(nPrints) - 1) : null;
  const due = !last || now >= Number(last.printedAt) + 900;
  if (due && !(last && last.depth === 0n && (await book.preview()).depth === 0n)) {
    try { const tx = await send(book, "print"); await tx.wait(1, 90_000); log("printed", tx.hash); }
    catch (e) { signer.reset(); log("print failed:", why(e)); }
    // poke only a live market: a frozen one (thin or stale prints) would revert
    if (perp && (await perp.mark().catch(() => [0n, false]))[1]) try { const tx = await send(perp, "poke"); await tx.wait(1, 90_000); log("poked perp", tx.hash); }
    catch (e) { signer.reset(); if (!/Frozen/.test(why(e))) log("poke failed:", why(e)); }
  }
  // look at open fills only; finished or slashed ones are skipped next time
  const ids = []; for (let id = from; id < Number(nFills); id++) if (!closed.has(id)) ids.push(id);
  for (const [id, f] of await readAll(ids, (i) => book.fills(i))) {
    const st = Number(f.state);
    if (st >= 3) { closed.add(id); while (closed.delete(from)) from++; continue; }
    let late = false;
    if (st === 0) late = now > Number(f.filledAt) + CRED;
    else { const end = Number(f.startAt) + Number(f.hoursBought) * 3600; late = now > Number(f.lastBeat) + BEAT && Number(f.lastBeat) + BEAT < end; }
    if (late) {
      try { const tx = await send(book, "slash", id); await tx.wait(1, 90_000); log("slashed fill", id, tx.hash); }
      catch (e) { signer.reset(); log("slash", id, "failed:", why(e)); }
    }
  }
  if (perp) await liquidations(head.number);
}

log("keeper", wallet.address, "book", BOOK_ADDR);
for (;;) {
  try { await tick(); } catch (e) { log("tick error:", why(e)); }
  await new Promise((r) => setTimeout(r, Math.max(1, Number(env.KEEPER_TICK || 60)) * 1000));
}
