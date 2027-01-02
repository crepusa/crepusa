// Runs the real keeper and provider agent against a local chain (npx hardhat node --port 8549), about a minute.
//   node agent/e2e-local.mjs
import { spawn, execSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { ethers } from "ethers"; import { BOOK, PERP, ERC20 } from "./abi.mjs";
const here = path.dirname(fileURLToPath(import.meta.url)), engine = path.join(here, "../engine"), RPC = "http://127.0.0.1:8549";
execSync("npx hardhat run scripts/deploy.cjs --network localhost && npx hardhat run scripts/mint-local.cjs --network localhost", { cwd: engine, stdio: "ignore" });
const dep = JSON.parse(fs.readFileSync(path.join(engine, "data/localhost.json"))), rpc = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
const w = (i) => ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk", "", `m/44'/60'/0'/0/${i}`).connect(rpc);
const [maker, agent, renter, trader, lp, keeper] = [0, 1, 2, 3, 4, 7].map(w), U = (n) => ethers.parseUnits(String(n), 6), MAX = ethers.MaxUint256;
const book = new ethers.Contract(dep.book, BOOK, rpc), perp = new ethers.Contract(dep.perp, PERP, rpc), usd = new ethers.Contract(dep.stable, ERC20, rpc);
const tx = async (p) => (await p).wait(), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, s = 45) => { for (let i = 0; i < s * 4; i++) { if (await f()) { console.log("ok  ", what); return; } await sleep(250); } throw new Error("timed out: " + what); };
const warp = async (s) => { await rpc.send("evm_increaseTime", [s]); await rpc.send("evm_mine", []); };
for (const a of [maker, agent, renter, trader, lp]) for (const c of [dep.book, dep.perp]) await tx(usd.connect(a).approve(c, MAX));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-")), kids = [], out = [];
const run = (file, who, extra) => { const k = path.join(tmp, file + ".key"); fs.writeFileSync(k, who.privateKey, { mode: 0o600 });
  const p = spawn(process.execPath, [path.join(here, file)], { env: { ...process.env, CREPUSA_RPC: RPC, CREPUSA_BOOK: dep.book, CREPUSA_PERP: dep.perp, KEEPER_KEY_FILE: k, PROVIDER_KEY_FILE: k, ...extra } });
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => out.push(`${file}: ${d}`)); kids.push(p); };
const round = async () => { const n = (await book.counts())[2]; await warp(901); await until(`keeper print ${n}`, async () => (await book.counts())[2] > n); };
let code = 0;
try {
  await tx(book.connect(maker).post(U(2), 600)); await tx(book.connect(agent).post(U(5), 5));
  await tx(book.connect(renter).fill(1, 1, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForTheRenterOnly1abcdefgh renter"));
  const auth = path.join(tmp, "authorized_keys");
  run("provider.mjs", agent, { ENDPOINT: "ssh renter@203.0.113.7", AUTHORIZED_KEYS: auth, HEALTH_CMD: "node -v", STATE_FILE: path.join(tmp, "state.json") });
  await until("agent delivers the rental", async () => (await book.fills(0)).state === 1n);
  await until("renter key installed", () => fs.readFileSync(auth, "utf8").includes("restrict,pty ssh-ed25519"));
  run("keeper.mjs", keeper, { KEEPER_TICK: "1" });
  await until("first print", async () => (await book.counts())[2] > 0n);
  await warp(3700);
  await until("keeper slashes the missed beats", async () => (await book.fills(0)).state === 4n);
  await until("agent removes the renter key", () => !fs.readFileSync(auth, "utf8").includes("ssh-ed25519"));
  for (let i = 0; i < 5; i++) await round();
  await until("perp is live", async () => (await perp.mark()).live);
  await tx(perp.connect(lp).deposit(U(50000), 0)); await tx(perp.connect(trader).open(true, U(1000), U(430), MAX));
  await tx(book.connect(maker).post(U(1.5), 600)); await tx(book.connect(maker).cancel(0));
  for (let i = 0; i < 14 && (await perp.positions(trader.address)).size > 0n; i++) await round();
  await until("keeper liquidates the losing long", async () => (await perp.positions(trader.address)).size === 0n);
  await tx(book.connect(maker).cancel(2)); await round();
  await until("an empty print is recorded", async () => { const n = (await book.counts())[2]; if ((await book.prints(n - 1n)).depth === 0n) return true; await warp(901); await sleep(1500); return false; });
  const n = (await book.counts())[2]; await warp(1900); await sleep(4000);
  if ((await book.counts())[2] !== n) throw new Error("keeper wasted gas on an empty book"); console.log("ok   an empty book is not printed again");
  await tx(book.connect(maker).post(U(2.05), 700)); for (let i = 0; i < 5; i++) await round(); // leaves a live market for the site
  console.log("ALL OK");
} catch (e) { code = 1; console.error("FAILED:", e.shortMessage || e.message); }
for (const p of kids) p.kill(); if (code) console.log(out.join("").slice(-3000)); else console.log(out.join("").split("\n").filter((l) => /failed|error|WARN|liquidated|slashed|removed/i.test(l)).join("\n"));
fs.rmSync(tmp, { recursive: true, force: true }); process.exit(code);
