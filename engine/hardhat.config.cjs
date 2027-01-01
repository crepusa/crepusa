require("@nomicfoundation/hardhat-chai-matchers");
require("@nomicfoundation/hardhat-ethers");
const fs = require("node:fs");
const os = require("node:os");
// Robinhood Chain mainnet (chain 4663, gas in ETH). The deployer key lives outside the repo.
const keyFile = process.env.CREPUSA_KEY || os.homedir() + "/.crepusa-mainnet/deployer.key";
const networks = { localhost: { url: "http://127.0.0.1:8549" } };
if (fs.existsSync(keyFile)) networks.robinhood = { url: process.env.RH_RPC || "https://rpc.mainnet.chain.robinhood.com", chainId: 4663, accounts: [fs.readFileSync(keyFile, "utf8").trim()] };
module.exports = { solidity: { version: "0.8.24", settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true } }, networks };
