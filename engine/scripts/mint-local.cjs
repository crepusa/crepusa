// Local only: gives Hardhat's dev accounts test tokens so the app can be exercised end to end.
const { ethers, network } = require("hardhat");
const dep = require("../data/localhost.json");
async function main() {
  if (network.name !== "localhost" && network.name !== "hardhat") throw new Error("local only");
  const t = await ethers.getContractAt("TestUSDC", dep.stable);
  const s = await ethers.getSigners();
  for (let i = 0; i < 6; i++) await (await t.mint(s[i].address, ethers.parseUnits("1000000", 6))).wait();
  console.log("minted 1,000,000 test stablecoin to accounts 0-5");
}
main().catch((e) => { console.error(e); process.exit(1); });
