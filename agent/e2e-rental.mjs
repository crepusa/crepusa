// A rental that runs its full hour with the real provider agent, on a local chain (npx hardhat node --port 8549).
//   node agent/e2e-rental.mjs
import { spawn, execSync } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { ethers } from "ethers"; import { BOOK, ERC20 } from "./abi.mjs";
const here = path.dirname(fileURLToPath(import.meta.url)), engine = path.join(here, "../engine"), RPC = "http://127.0.0.1:8549";
execSync("npx hardhat run scripts/deploy.cjs --network localhost && npx hardhat run scripts/mint-local.cjs --network localhost", { cwd: engine, stdio: "ignore" });
const dep = JSON.parse(fs.readFileSync(path.join(engine, "data/localhost.json"))), rpc = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
const w = (i) => ethers.HDNodeWallet.fromPhrase("test test test test test test test test test test test junk", "", `m/44'/60'/0'/0/${i}`).connect(rpc);
const agent = w(1), renter = w(2), book = new ethers.Contract(dep.book, BOOK, rpc), usd = new ethers.Contract(dep.stable, ERC20, rpc);
const tx = async (p) => (await p).wait(), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, f, s = 20) => { for (let i = 0; i < s * 5; i++) { if (await f()) return; await sleep(200); } throw new Error("timed out: " + what); };
for (const a of [agent, renter]) await tx(usd.connect(a).approve(dep.book, ethers.MaxUint256));
const start = await usd.balanceOf(agent.address);
await tx(book.connect(agent).post(ethers.parseUnits("5", 6), 1));
await tx(book.connect(renter).fill(0, 1, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyForTheRenterOnly1abcdefgh renter"));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-")), auth = path.join(tmp, "authorized_keys"), key = path.join(tmp, "k"), out = [];
fs.writeFileSync(key, agent.privateKey, { mode: 0o600 });
const p = spawn(process.execPath, [path.join(here, "provider.mjs")], { env: { ...process.env, CREPUSA_RPC: RPC, CREPUSA_BOOK: dep.book, PROVIDER_KEY_FILE: key, ENDPOINT: "ssh renter@203.0.113.7", AUTHORIZED_KEYS: auth, HEALTH_CMD: "node -v", STATE_FILE: path.join(tmp, "state.json"), PROVIDER_TICK: "1" } });
for (const s of [p.stdout, p.stderr]) s.on("data", (d) => out.push(String(d)));
let code = 0;
try {
  await until("deliver", async () => (await book.fills(0)).state === 1n);
  const end = Number(await book.endOf(0)); let beats = 0;
  for (;;) {
    const now = Number((await rpc.getBlock("latest")).timestamp); if (now >= end) break;
    const was = (await book.fills(0)).lastBeat;
    await rpc.send("evm_increaseTime", [Math.min(200, end - now + 1)]); await rpc.send("evm_mine", []);
    if (now + 200 < end) { await until("beat", async () => (await book.fills(0)).lastBeat > was); beats++; }
  }
  await until("finish", async () => (await book.fills(0)).state > 2n);
  await until("key removed", () => !fs.readFileSync(auth, "utf8").includes("ssh-ed25519"));
  await tx(book.connect(agent).withdraw(0)).catch(() => {});
  const f = await book.fills(0), gain = (await usd.balanceOf(agent.address)) - start;
  console.log(`beats ${beats}, state ${f.state}, paid ${ethers.formatUnits(f.paid, 6)}, provider net ${ethers.formatUnits(gain, 6)}`);
  if (f.state !== 3n || gain !== ethers.parseUnits("5", 6)) throw new Error("expected a finished rental and $5 net");
  console.log("ALL OK");
} catch (e) { code = 1; console.error("FAILED:", e.shortMessage || e.message, "\n" + out.join("").slice(-2500)); }
p.kill(); await sleep(300); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(code);
