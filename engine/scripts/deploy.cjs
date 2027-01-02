// Deploys CrepusaBook + CrepusaPerp.
//   npx hardhat run scripts/deploy.cjs --network robinhood   (USDG on Robinhood Chain)
//   npx hardhat run scripts/deploy.cjs --network localhost   (deploys a test token first)
// Writes data/<network>.json, which the site and the agents read.
const { ethers, network } = require("hardhat");
const fs = require("node:fs");
const path = require("node:path");

const STABLE = { robinhood: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168" }; // USDG, 6 decimals
const MARKET = process.env.MARKET || "H100 80GB SXM, 1 GPU-hour";
const SKEW_SCALE = BigInt(process.env.SKEW_SCALE_HOURS || 100_000) * 1_000_000n; // GPU-hours, 6 decimals; 5% of it is the most one side can hold
const SIDE_CAP = BigInt(process.env.SIDE_CAP_USD || 10_000) * 1_000_000n; // max notional per side (immutable; start small until the book is deep)
// what the site needs to add the chain to a wallet and link the explorer
const NET = { robinhood: { chainName: "Robinhood Chain", publicRpc: "https://rpc.mainnet.chain.robinhood.com", explorer: "https://robinhoodchain.blockscout.com" } };

async function main() {
  const [me] = await ethers.getSigners();
  const arbiter = process.env.ARBITER || me.address;
  let stable = STABLE[network.name];
  if (!stable) {
    const t = await (await ethers.getContractFactory("TestUSDC")).deploy();
    await t.waitForDeployment();
    stable = await t.getAddress();
    console.log("test token", stable);
  }
  const book = await (await ethers.getContractFactory("CrepusaBook")).deploy(stable, MARKET, arbiter);
  await book.waitForDeployment();
  const perp = await (await ethers.getContractFactory("CrepusaPerp")).deploy(stable, await book.getAddress(), SKEW_SCALE, SIDE_CAP);
  await perp.waitForDeployment();
  const out = {
    network: network.name,
    chainId: Number((await ethers.provider.getNetwork()).chainId),
    ...(NET[network.name] || {}),
    market: MARKET,
    stable,
    book: await book.getAddress(),
    perp: await perp.getAddress(),
    arbiter,
    deployer: me.address,
    deployedAt: new Date().toISOString(),
    block: await ethers.provider.getBlockNumber(),
    bookTx: book.deploymentTransaction().hash,
    perpTx: perp.deploymentTransaction().hash,
  };
  fs.mkdirSync(path.join(__dirname, "../data"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, `../data/${network.name}.json`), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
