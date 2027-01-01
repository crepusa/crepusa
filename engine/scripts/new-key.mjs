// Creates a fresh Robinhood Chain deployer wallet at ~/.crepusa-mainnet/deployer.key (mode 600) and prints ONLY its address.
// Run it yourself in your own terminal. The key never leaves that file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Wallet } from "ethers";

const dir = path.join(os.homedir(), ".crepusa-mainnet");
const file = path.join(dir, "deployer.key");
if (fs.existsSync(file)) {
  const w = new Wallet(fs.readFileSync(file, "utf8").trim());
  console.log("Key already exists. Address:", w.address);
  process.exit(0);
}
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const w = Wallet.createRandom();
fs.writeFileSync(file, w.privateKey + "\n", { mode: 0o600 });
console.log("New deployer address:", w.address);
console.log("Fund it with a little ETH on Robinhood Chain (gas) before deploying.");
