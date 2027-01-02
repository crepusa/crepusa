#!/usr/bin/env node
// Crepusa provider agent. Runs ON the GPU machine you rent out.
//
// For every fill on your quotes it:
//   1. adds the renter's SSH public key to AUTHORIZED_KEYS (tagged with the fill id),
//   2. publishes ENDPOINT on-chain with deliver() inside the 10-minute window,
//   3. calls beat() every BEAT_EVERY seconds while the GPU health check passes
//      (if the check fails it stops beating; the fill becomes slashable, as the rules say),
//   4. claims the streamed payment, calls finish() at the end and removes the key.
//
// Env:
//   CREPUSA_RPC       https://rpc.mainnet.chain.robinhood.com (default)
//   CREPUSA_BOOK      CrepusaBook address (or CREPUSA_DEPLOYMENT=path/to/robinhood.json)
//   CREPUSA_FROM_BLOCK block the book was deployed at (read from the deployment file when given)
//   PROVIDER_KEY_FILE   file holding this provider's private key (default ~/.crepusa-provider/key)
//   ENDPOINT            what renters connect to, e.g. "ssh ubuntu@203.0.113.7 -p 22"
//   AUTHORIZED_KEYS     file this agent writes the renters' public keys to. sshd must read it for a separate
//                       renter user (README, "Rent out a GPU"; for example /var/lib/crepusa/renter_keys):
//                       a renter must never get a shell as the user that runs this agent, or they can read KEY_FILE.
//                       The agent's own ~/.ssh/authorized_keys is refused unless ALLOW_SAME_USER=1.
//   RENTER_USER         optional: Unix user renters log in as; their processes are killed when a fill ends (needs the sudo rule in the README)
//   HEALTH_CMD          default "nvidia-smi --query-gpu=name --format=csv,noheader"
//   BEAT_EVERY          seconds between beats (default 180, must stay under 300)
//   STATE_FILE          default ~/.crepusa-provider/state.json
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { ethers } from "ethers";
import { BOOK } from "./abi.mjs";

const env = process.env;
const home = os.homedir();
const RPC = env.CREPUSA_RPC || "https://rpc.mainnet.chain.robinhood.com";
const dep = env.CREPUSA_DEPLOYMENT ? JSON.parse(fs.readFileSync(env.CREPUSA_DEPLOYMENT, "utf8")) : {};
const BOOK_ADDR = env.CREPUSA_BOOK || dep.book;
const KEY_FILE = env.PROVIDER_KEY_FILE || path.join(home, ".crepusa-provider/key");
const ENDPOINT = env.ENDPOINT;
const AUTH = env.AUTHORIZED_KEYS || path.join(home, ".ssh/authorized_keys");
const HEALTH = env.HEALTH_CMD || "nvidia-smi --query-gpu=name --format=csv,noheader";
const BEAT_EVERY = Math.min(Number(env.BEAT_EVERY || 180), 270);
const STATE_FILE = env.STATE_FILE || path.join(home, ".crepusa-provider/state.json");
const FROM_BLOCK = Number(env.CREPUSA_FROM_BLOCK || dep.block || 0);
const RENTER_USER = env.RENTER_USER || "";
const TX_TIMEOUT = 90_000; // a stuck transaction must not freeze the beat loop
const LOOKBACK = 200_000;  // blocks searched for a fill's key; a fill must be delivered within 10 minutes anyway
const TAG = (id) => `crepusa-fill-${id}`;

if (!BOOK_ADDR || !ENDPOINT) {
  console.error("Set CREPUSA_BOOK (or CREPUSA_DEPLOYMENT) and ENDPOINT.");
  process.exit(1);
}
if (path.resolve(AUTH) === path.resolve(home, ".ssh/authorized_keys") && env.ALLOW_SAME_USER !== "1") {
  console.error("AUTHORIZED_KEYS points at this user's own authorized_keys: renters would get a shell as the agent user and could read the provider key.\n"
    + "Create a separate renter account as the README shows and set AUTHORIZED_KEYS=/var/lib/crepusa/renter_keys, or set ALLOW_SAME_USER=1 if you accept the risk.");
  process.exit(1);
}
try { if ((fs.statSync(KEY_FILE).mode & 0o077) !== 0) fs.chmodSync(KEY_FILE, 0o600); } catch { /* not POSIX */ }

const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 }); // no cached nonce: transactions follow each other quickly
const wallet = new ethers.Wallet(fs.readFileSync(KEY_FILE, "utf8").trim(), provider);
const signer = new ethers.NonceManager(wallet); // several transactions per tick: keep nonces in order
const book = new ethers.Contract(BOOK_ADDR, BOOK, signer);
const log = (...a) => console.log(new Date().toISOString(), ...a);
const why = (e) => [e.shortMessage || e.message, e.error?.message].filter(Boolean).join(": ");

const state = fs.existsSync(STATE_FILE) ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) : { scanned: 0, fills: {} };
const save = () => { // write then rename, so a crash never leaves half a file
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
};

function healthy() {
  try { return execSync(HEALTH, { stdio: ["ignore", "pipe", "ignore"], timeout: 20_000 }).toString().trim().length > 0; }
  catch { return false; }
}

// Only well-formed single-line OpenSSH public keys are installed, with restrictive options.
function validKey(k) {
  return /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/=]{40,1000}( [^\n\r]{0,400})?$/.test(k.trim());
}

function addKey(id, key) {
  fs.mkdirSync(path.dirname(AUTH), { recursive: true, mode: 0o700 });
  const cur = fs.existsSync(AUTH) ? fs.readFileSync(AUTH, "utf8") : "";
  if (cur.split("\n").some((l) => l.endsWith(" " + TAG(id)))) return; // exact tag: crepusa-fill-1 must not match crepusa-fill-12
  const body = key.trim().split(" ").slice(0, 2).join(" ");
  // restrict = no port, agent or X11 forwarding and no user rc; pty gives the renter a normal terminal
  fs.appendFileSync(AUTH, `${cur && !cur.endsWith("\n") ? "\n" : ""}restrict,pty ${body} ${TAG(id)}\n`, { mode: 0o600 });
}

function removeKey(id) {
  if (!fs.existsSync(AUTH)) return;
  const kept = fs.readFileSync(AUTH, "utf8").split("\n").filter((l) => !l.endsWith(" " + TAG(id)));
  fs.writeFileSync(AUTH, kept.join("\n"), { mode: 0o600 });
  // other renters may share the account: only clear it when nobody else is still being served
  const others = Object.entries(state.fills).some(([k, s]) => Number(k) !== id && s.status === "running" && !s.keyGone);
  if (!RENTER_USER || others) return;
  const run = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore", timeout: 10_000 }).status;
  if (process.getuid?.() === 0) run("pkill", ["-KILL", "-u", RENTER_USER]); else run("sudo", ["-n", "/usr/bin/pkill", "-KILL", "-u", RENTER_USER]);
  if (run("pgrep", ["-u", RENTER_USER]) === 0) log("WARNING: fill", id, "is over but", RENTER_USER, "still has processes running; check the sudo rule in the README");
}

async function send(label, fn) {
  try { const tx = await fn(); await tx.wait(1, TX_TIMEOUT); log(label, tx.hash); return true; }
  catch (e) { signer.reset(); log(label, "failed:", why(e)); return false; }
}

async function scan() {
  const { nFills } = await book.counts();
  for (let id = state.scanned; id < Number(nFills); id++) {
    const f = await book.fills(id);
    if (f.provider.toLowerCase() === wallet.address.toLowerCase()) state.fills[id] = { status: "new" };
    state.scanned = id + 1;
  }
  save();
}

async function sshKeyOf(id) {
  // public RPCs cap the block range of one getLogs, so look back from the fill's own block
  const head = await provider.getBlockNumber();
  const ev = await book.queryFilter(book.filters.Filled(id), Math.max(FROM_BLOCK, head - LOOKBACK), head);
  return ev[0]?.args?.sshKey;
}

async function tick() {
  await scan();
  // the contract judges deadlines by block time, so this agent does too: a GPU box with a wrong clock must not miss beats
  const now = Number((await provider.getBlock("latest")).timestamp);
  const ok = healthy();
  // Beats go first: a slow deliver, claim or finish for one renter must not make another renter's beat late.
  const beats = [];
  for (const [sid, s] of Object.entries(state.fills)) {
    if (s.status !== "running") continue;
    try { if (await beatDue(Number(sid), now, ok)) beats.push(Number(sid)); } catch (e) { log("fill", sid, "error:", why(e)); }
  }
  // Every due beat in one transaction, so one stuck send cannot starve the rest. beatMany reverts
  // as a whole if any one fill is past its window, so on failure fall back to one beat per fill.
  if (beats.length > 1 && !(await send(`beat ${beats.join(",")}`, () => book.beatMany(beats))))
    for (const id of beats) await send(`beat ${id}`, () => book.beat(id));
  else if (beats.length === 1) await send(`beat ${beats[0]}`, () => book.beat(beats[0]));
  for (const [sid, s] of Object.entries(state.fills)) {
    const id = Number(sid);
    if (s.status === "done") continue;
    try { await handle(id, s, now, ok); } catch (e) { log("fill", id, "error:", why(e)); } // one bad fill must not stop the others
  }
  save();
}

async function beatDue(id, now, ok) {
  const f = await book.fills(id), st = Number(f.state);
  if ((st !== 1 && st !== 2) || now >= Number(await book.endOf(id))) return false;
  if (!ok) { log("fill", id, "health check failing; skipping beat"); return false; }
  return now - Number(f.lastBeat) >= BEAT_EVERY - 30;
}

async function handle(id, s, now, ok) {
  {
    const f = await book.fills(id);
    const st = Number(f.state);
    if (st >= 3) { removeKey(id); s.status = "done"; log("fill", id, st === 3 ? "finished" : "slashed"); return; }
    if (st === 0) {
      if (now > Number(f.filledAt) + 600) { if (!s.missed) { s.missed = true; log("fill", id, "delivery window missed; it can be slashed"); } return; }
      const key = await sshKeyOf(id);
      if (!ok) { log("fill", id, "health check failing; not delivering"); return; }
      // Deliver even when the renter's key is unusable: skipping delivery would let the renter
      // get slashed money (payment + 2x bond) back for a key they broke on purpose.
      if (key && validKey(key)) addKey(id, key);
      else log("fill", id, "renter key is not a valid OpenSSH public key; delivering the endpoint without installing it");
      if (await send(`deliver ${id}`, () => book.deliver(id, ENDPOINT))) s.status = "running";
      return;
    }
    s.status = "running"; // also after a deliver whose receipt timed out
    const end = Number(await book.endOf(id));
    if (now >= end) {
      if (!s.keyGone) { removeKey(id); s.keyGone = true; log("fill", id, "time is up; renter key removed"); }
      if (end > Number(f.lastBeat) + 300) return; // a beat was missed: finish() would be refused
      if (st === 2 && now < end + 3 * 86400) return; // disputed: wait for the ruling or for it to lapse
      if (await send(`finish ${id}`, () => book.finish(id))) s.status = "done";
      return;
    }
    if (st === 1 && (await book.earned(id)) - f.paid > 0n && (s.lastClaim || 0) + 3600 < now) {
      if (await send(`claim ${id}`, () => book.claim(id))) s.lastClaim = now;
    }
  }
}

log("provider", wallet.address, "book", BOOK_ADDR, "endpoint", ENDPOINT);
for (;;) {
  try { await tick(); } catch (e) { log("tick error:", why(e)); }
  await new Promise((r) => setTimeout(r, Number(env.PROVIDER_TICK || 30) * 1000));
}
